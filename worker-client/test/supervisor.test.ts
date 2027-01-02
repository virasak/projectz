import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerClientRole } from "../../src/domain/worker-protocol";
import {
  buildScrubbedChildEnv,
  computeRestartDelayMs,
  createLinePrefixWriter,
  DEFAULT_MAX_RESTARTS,
  DEFAULT_RESTART_BACKOFF_CAP_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  DEFAULT_SUPERVISOR_ROLES,
  DEFAULT_UPTIME_RESET_MS,
  parseSupervisorArgs,
  parseSupervisorRolesCsv,
  REJECTED_ROLE_FLAGS,
  ROLE_BUNDLE_FILES,
  resolveSupervisorRoles,
  runSupervisor,
  runSupervisorCli,
  SCRUBBED_CHILD_ENV_VARS,
  type SupervisorChildProcess,
  type SupervisorSignalSource,
  type SupervisorTimerHandle,
  type SupervisorTimers,
  validateSupervisorRoles,
} from "../src/supervisor";

const tempDirs: string[] = [];

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

interface FakeTimerTask {
  id: number;
  fireAt: number;
  delayMs: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeTimers(initialNow = 1_000_000) {
  let nowMs = initialNow;
  let nextId = 1;
  const tasks: FakeTimerTask[] = [];
  const handleToTask = new Map<SupervisorTimerHandle, FakeTimerTask>();

  const timers: SupervisorTimers = {
    setTimeout(fn, delayMs) {
      const handle: SupervisorTimerHandle = {};
      const task: FakeTimerTask = {
        id: nextId++,
        fireAt: nowMs + delayMs,
        delayMs,
        fn,
        cleared: false,
      };
      tasks.push(task);
      handleToTask.set(handle, task);
      return handle;
    },
    clearTimeout(handle) {
      const task = handleToTask.get(handle);
      if (task) {
        task.cleared = true;
      }
    },
    now: () => nowMs,
  };

  function advanceBy(ms: number): void {
    const target = nowMs + ms;
    while (true) {
      const next = tasks
        .filter((t) => !t.cleared && t.fireAt <= target)
        .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id)[0];
      if (!next) {
        break;
      }
      nowMs = next.fireAt;
      next.cleared = true;
      next.fn();
    }
    nowMs = target;
  }

  function pendingDelays(): number[] {
    return tasks.filter((t) => !t.cleared).map((t) => t.delayMs);
  }

  return { timers, advanceBy, pendingDelays, getNow: () => nowMs };
}

class FakeChild extends EventEmitter implements SupervisorChildProcess {
  pid = Math.floor(Math.random() * 10000) + 1000;
  stdout = new PassThrough();
  stderr = new PassThrough();
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

class FakeSignalSource implements SupervisorSignalSource {
  private readonly emitter = new EventEmitter();

  on(event: NodeJS.Signals, listener: () => void): void {
    this.emitter.on(event, listener);
  }

  off(event: NodeJS.Signals, listener: () => void): void {
    this.emitter.off(event, listener);
  }

  emit(event: NodeJS.Signals): void {
    this.emitter.emit(event);
  }

  listenerCount(event: NodeJS.Signals): number {
    return this.emitter.listenerCount(event);
  }
}

function createBufferStream() {
  let content = "";
  return {
    stream: {
      write(text: string): boolean {
        content += text;
        return true;
      },
    },
    text: () => content,
  };
}

async function setupValidFixture(options?: {
  tokens?: Record<string, { role: string; token: string }>;
  projectJson?: Record<string, unknown>;
}) {
  const root = await makeTempDir("pz-sup-");
  const configDir = await makeTempDir("pz-sup-cfg-");
  const tokensPath = path.join(configDir, "demo-tokens.json");

  await writeJson(tokensPath, {
    baseUrl: "https://sup.example.com",
    projectId: "proj_sup",
    actors: options?.tokens ?? {
      "demo-triage": { role: "triage_agent", token: "SECRET_TRIAGE_TOK_111" },
      "demo-builder": { role: "builder_agent", token: "SECRET_BUILDER_TOK_222" },
      "demo-reviewer": { role: "reviewer_agent", token: "SECRET_REVIEWER_TOK_333" },
    },
  });

  await writeJson(path.join(root, ".projectz.json"), {
    url: "https://sup.example.com",
    projectId: "proj_sup",
    slug: "demo",
    ...(options?.projectJson ?? {}),
  });

  return { root, configDir, tokensPath };
}

describe("supervisor role and CLI parsing", () => {
  it("maps roles to their expected bundle files", () => {
    expect(ROLE_BUNDLE_FILES).toEqual({
      triage: "triage-cli.js",
      builder: "cli.js",
      reviewer: "reviewer-cli.js",
    });
    expect(DEFAULT_SUPERVISOR_ROLES).toEqual(["triage", "builder", "reviewer"]);
    expect(DEFAULT_MAX_RESTARTS).toBe(5);
  });

  it("parses and deduplicates --roles csv", () => {
    expect(parseSupervisorRolesCsv("builder,triage,builder,reviewer")).toEqual([
      "builder",
      "triage",
      "reviewer",
    ]);
    expect(parseSupervisorRolesCsv(" triage , reviewer ")).toEqual(["triage", "reviewer"]);
  });

  it("rejects empty, unknown, and pm role entries with helpful triage hint", () => {
    expect(() => parseSupervisorRolesCsv("")).toThrow(/must not be empty/i);
    expect(() => parseSupervisorRolesCsv("   ")).toThrow(/must not be empty/i);
    expect(() => parseSupervisorRolesCsv("triage,")).toThrow(/empty role/i);
    expect(() => parseSupervisorRolesCsv(",builder")).toThrow(/empty role/i);
    expect(() => parseSupervisorRolesCsv("pm")).toThrow(/renamed to 'triage'/i);
    expect(() => parseSupervisorRolesCsv("builder,pm")).toThrow(/renamed to 'triage'/i);
    expect(() => parseSupervisorRolesCsv("admin")).toThrow(/Unknown role 'admin'/i);
  });

  it("uses projectz.json roles by default and falls back to all three roles", async () => {
    const withRoles = await setupValidFixture({
      projectJson: { roles: ["reviewer", "builder", "reviewer"] },
    });
    expect(
      resolveSupervisorRoles(
        undefined,
        { configDir: withRoles.configDir },
        { HOME: withRoles.configDir },
        { cwd: withRoles.root, useHostHomeFallback: false }
      )
    ).toEqual(["reviewer", "builder"]);

    const withoutRoles = await setupValidFixture();
    expect(
      resolveSupervisorRoles(
        undefined,
        { configDir: withoutRoles.configDir },
        { HOME: withoutRoles.configDir },
        { cwd: withoutRoles.root, useHostHomeFallback: false }
      )
    ).toEqual(["triage", "builder", "reviewer"]);
  });

  it("parses shared flags and strips supervisor-only flags from forwardedArgs", () => {
    const parsed = parseSupervisorArgs([
      "--roles",
      "triage,builder",
      "--max-restarts",
      "3",
      "--url",
      "https://example.com",
      "--project=PZ",
      "--slug",
      "demo",
      "--token-file",
      "/tmp/t.json",
      "--config-dir",
      "/tmp/cfg",
      "--config",
      "/tmp/explicit.json",
      "--base-branch",
      "main",
      "--repo-dir",
      "/tmp/repo",
      "--worktree-dir",
      "/tmp/wt",
      "--name",
      "node-1",
      "--hostname",
      "host-1",
      "--claim-mode",
      "client",
      "--lease-ttl",
      "600",
      "--poll-fallback-ms",
      "5000",
      "--once",
      "--dry-run",
    ]);

    expect(parsed.mode).toBe("run");
    expect(parsed.roles).toEqual(["triage", "builder"]);
    expect(parsed.maxRestarts).toBe(3);
    expect(parsed.once).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.forwardedArgs).not.toContain("--roles");
    expect(parsed.forwardedArgs).not.toContain("--max-restarts");
    expect(parsed.forwardedArgs).not.toContain("--json");
    expect(parsed.forwardedArgs).toEqual([
      "--url",
      "https://example.com",
      "--project=PZ",
      "--slug",
      "demo",
      "--token-file",
      "/tmp/t.json",
      "--config-dir",
      "/tmp/cfg",
      "--config",
      "/tmp/explicit.json",
      "--base-branch",
      "main",
      "--repo-dir",
      "/tmp/repo",
      "--worktree-dir",
      "/tmp/wt",
      "--name",
      "node-1",
      "--hostname",
      "host-1",
      "--claim-mode",
      "client",
      "--lease-ttl",
      "600",
      "--poll-fallback-ms",
      "5000",
      "--once",
      "--dry-run",
    ]);
  });

  it("supports --max-restarts 0 and rejects negative or non-integer values", () => {
    expect(parseSupervisorArgs(["--max-restarts", "0"]).maxRestarts).toBe(0);
    expect(() => parseSupervisorArgs(["--max-restarts", "-1"])).toThrow(/non-negative integer/i);
    expect(() => parseSupervisorArgs(["--max-restarts", "1.5"])).toThrow(/non-negative integer/i);
    expect(() => parseSupervisorArgs(["--max-restarts", "abc"])).toThrow(/non-negative integer/i);
  });

  it("rejects all 18 role-specific flags (both spaced and =) with single-role guidance", () => {
    expect(REJECTED_ROLE_FLAGS).toHaveLength(18);
    for (const flag of REJECTED_ROLE_FLAGS) {
      expect(() => parseSupervisorArgs([flag, "val"])).toThrow(
        /projectz-triage, projectz-builder, or projectz-reviewer/
      );
      expect(() => parseSupervisorArgs([`${flag}=val`])).toThrow(
        /projectz-triage, projectz-builder, or projectz-reviewer/
      );
    }
  });

  it("rejects PROJECTZ_TOKEN in supervisor env", async () => {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runSupervisorCli([], {
      env: { PROJECTZ_TOKEN: "SECRET_SHOULD_FAIL" },
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    expect(code).toBe(1);
    expect(stderr.text()).toContain("PROJECTZ_TOKEN");
    expect(stderr.text()).not.toContain("SECRET_SHOULD_FAIL");
  });

  it("rejects setup subcommand with hint pointing to single-role CLIs", async () => {
    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runSupervisorCli(["setup"], {
      env: {},
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    expect(code).toBe(1);
    expect(stderr.text()).toContain("projectz-triage setup");
    expect(stderr.text()).toContain("projectz-builder setup");
    expect(stderr.text()).toContain("projectz-reviewer setup");
  });

  it("handles --help and --version", async () => {
    const helpOut = createBufferStream();
    expect(
      await runSupervisorCli(["--help"], { env: {}, stdout: helpOut.stream })
    ).toBe(0);
    expect(helpOut.text()).toContain("projectz-worker");
    expect(helpOut.text()).toContain("--roles");

    const verOut = createBufferStream();
    expect(
      await runSupervisorCli(["-v"], { env: {}, version: "v1.2.3", stdout: verOut.stream })
    ).toBe(0);
    expect(verOut.text().trim()).toBe("v1.2.3");
  });

  it("scrubs all 17 role-specific env vars and sets PROJECTZ_DEFAULT_ROLE", () => {
    expect(SCRUBBED_CHILD_ENV_VARS).toHaveLength(17);
    const parentEnv: Record<string, string | undefined> = {
      HOME: "/home/user",
      PATH: "/usr/bin",
      KEEP_ME: "yes",
    };
    for (const key of SCRUBBED_CHILD_ENV_VARS) {
      parentEnv[key] = `val_${key}`;
    }

    const childEnv = buildScrubbedChildEnv(parentEnv, "reviewer");
    for (const key of SCRUBBED_CHILD_ENV_VARS) {
      expect(childEnv[key]).toBeUndefined();
      expect(key in childEnv).toBe(false);
    }
    expect(childEnv.PROJECTZ_DEFAULT_ROLE).toBe("reviewer");
    expect(childEnv.HOME).toBe("/home/user");
    expect(childEnv.KEEP_ME).toBe("yes");
  });
});

describe("supervisor pre-flight validation and config subcommand", () => {
  it("passes with distinct actors/tokens and auto-generated PID-based clientIds", async () => {
    const { root, configDir } = await setupValidFixture();
    const result = validateSupervisorRoles(
      ["triage", "builder", "reviewer"],
      { configDir },
      {},
      { cwd: root, commandExists: () => true }
    );
    expect(result.ok).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(result.roles.every((r) => r.ok && r.explicitClientId === null)).toBe(true);
  });

  it("collects errors across ALL roles before spawning zero children", async () => {
    const root = await makeTempDir("pz-sup-empty-");
    const spawnSpy = vi.fn();
    const stderr = createBufferStream();

    const code = await runSupervisorCli(["--roles", "triage,builder,reviewer"], {
      cwd: root,
      env: {},
      spawn: spawnSpy,
      stderr: stderr.stream,
      commandExists: () => true,
    });

    expect(code).toBe(1);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(stderr.text()).toContain("[triage]");
    expect(stderr.text()).toContain("[builder]");
    expect(stderr.text()).toContain("[reviewer]");
    expect(stderr.text()).toContain("Missing required url");
    expect(stderr.text()).toContain("Missing required project");
    expect(stderr.text()).toContain("Missing authentication");
  });

  it("detects invalid runtime configuration", async () => {
    const { root, configDir } = await setupValidFixture({
      projectJson: {
        builder: { runtime: "custom" },
      },
    });
    const result = validateSupervisorRoles(
      ["triage", "builder"],
      { configDir },
      {},
      { cwd: root, commandExists: () => true }
    );
    expect(result.ok).toBe(false);
    const builder = result.roles.find((r) => r.role === "builder");
    expect(builder?.ok).toBe(false);
    expect(builder?.errors.join(" ")).toMatch(/customCmd/i);
  });

  it("detects duplicate actorId, devActorId, explicit clientId, and shared Bearer tokens without leaking secret values", async () => {
    const sharedSecret = "SUPER_SECRET_SHARED_TOKEN_XYZ_987";
    const { root, configDir } = await setupValidFixture({
      tokens: {
        "shared-actor": { role: "triage_agent", token: sharedSecret },
        "builder-tok": { role: "builder_agent", token: sharedSecret },
        "reviewer-tok": { role: "reviewer_agent", token: "DISTINCT_REVIEWER_SECRET" },
      },
      projectJson: {
        triage: { actor: "shared-actor", clientId: "dup-client" },
        builder: { actor: "builder-tok", clientId: "dup-client" },
        reviewer: { devActorId: "dev-dup" },
      },
    });

    const result = validateSupervisorRoles(
      ["triage", "builder", "reviewer"],
      { configDir },
      {},
      { cwd: root, commandExists: () => true }
    );

    expect(result.ok).toBe(false);
    expect(result.conflicts.some((c) => c.kind === "clientId")).toBe(true);
    expect(result.conflicts.some((c) => c.kind === "token")).toBe(true);
    expect(JSON.stringify(result.conflicts)).not.toContain(sharedSecret);
    expect(JSON.stringify(result.conflicts)).not.toContain("DISTINCT_REVIEWER_SECRET");

    const dupDevRoot = await makeTempDir("pz-sup-dev-");
    await writeJson(path.join(dupDevRoot, ".projectz.json"), {
      url: "https://sup.example.com",
      projectId: "proj_sup",
      triage: { devActorId: "same-dev" },
      builder: { devActorId: "same-dev" },
      reviewer: { devActorId: "other-dev" },
    });
    const devResult = validateSupervisorRoles(
      ["triage", "builder", "reviewer"],
      {},
      {},
      { cwd: dupDevRoot, commandExists: () => true }
    );
    expect(devResult.conflicts.some((c) => c.kind === "devActorId")).toBe(true);
    expect(devResult.ok).toBe(false);

    const dupActorRoot = await makeTempDir("pz-sup-actor-");
    const dupActorCfg = await makeTempDir("pz-sup-actor-cfg-");
    await writeJson(path.join(dupActorCfg, "config.json"), {
      url: "https://sup.example.com",
      projectId: "proj_sup",
      triage: { actor: "same-actor", token: "TOK_A" },
      builder: { actor: "same-actor", token: "TOK_B" },
    });
    const actorResult = validateSupervisorRoles(
      ["triage", "builder"],
      { configDir: dupActorCfg },
      {},
      { cwd: dupActorRoot, commandExists: () => true }
    );
    expect(actorResult.conflicts.some((c) => c.kind === "actorId")).toBe(true);
  });

  it("runs projectz-worker config [--json] with conflicts and missing tokens and zero secret leaks", async () => {
    const sharedSecret = "RAW_TOKEN_MUST_NEVER_APPEAR_999";
    const { root, configDir } = await setupValidFixture({
      tokens: {
        "demo-triage": { role: "triage_agent", token: sharedSecret },
        "demo-builder": { role: "builder_agent", token: sharedSecret },
      },
      projectJson: {
        triage: { clientId: "same-id" },
        builder: { clientId: "same-id" },
      },
    });

    const jsonOut = createBufferStream();
    const jsonErr = createBufferStream();
    const jsonCode = await runSupervisorCli(
      ["config", "--json", "--roles", "triage,builder,reviewer", "--config-dir", configDir],
      {
        cwd: root,
        env: {},
        stdout: jsonOut.stream,
        stderr: jsonErr.stream,
        commandExists: () => true,
      }
    );

    // reviewer token lookup fails because no triage/reviewer? Actually reviewer is missing in token file so error is recorded.
    expect(jsonOut.text()).not.toContain(sharedSecret);
    expect(jsonErr.text()).not.toContain(sharedSecret);

    const parsed = JSON.parse(jsonOut.text());
    expect(parsed.roles).toEqual(["triage", "builder", "reviewer"]);
    expect(parsed.configs.triage.hasToken).toBe(true);
    expect(parsed.configs.builder.hasToken).toBe(true);
    expect("token" in parsed.configs.triage).toBe(false);
    expect(parsed.conflicts.some((c: { kind: string }) => c.kind === "token")).toBe(true);
    expect(parsed.conflicts.some((c: { kind: string }) => c.kind === "clientId")).toBe(true);
    expect(jsonCode).toBe(1);

    const textOut = createBufferStream();
    await runSupervisorCli(
      ["config", "--roles", "triage,builder", "--config-dir", configDir],
      {
        cwd: root,
        env: {},
        stdout: textOut.stream,
        stderr: createBufferStream().stream,
        commandExists: () => true,
      }
    );
    expect(textOut.text()).toContain("=== [triage] ===");
    expect(textOut.text()).toContain("=== [builder] ===");
    expect(textOut.text()).toContain("Conflicts:");
    expect(textOut.text()).not.toContain(sharedSecret);
  });
});

describe("supervisor output prefixing, restarts, shutdown, and one-shot", () => {
  it("prefixes partial chunks, handles CRLF, flushes trailing buffer on exit, and separates stdout/stderr", () => {
    const out: string[] = [];
    const writer = createLinePrefixWriter("[builder] ", (t) => out.push(t));
    writer.push("hel");
    writer.push("lo\r\nwor");
    writer.push("ld\npartial");
    expect(out).toEqual(["[builder] hello\n", "[builder] world\n"]);
    writer.flush();
    expect(out).toEqual(["[builder] hello\n", "[builder] world\n", "[builder] partial\n"]);
    writer.flush();
    expect(out).toHaveLength(3);
  });

  it("computes exponential backoff with 1s base, 2x factor, and 30s cap", () => {
    expect(computeRestartDelayMs(1)).toBe(1_000);
    expect(computeRestartDelayMs(2)).toBe(2_000);
    expect(computeRestartDelayMs(3)).toBe(4_000);
    expect(computeRestartDelayMs(4)).toBe(8_000);
    expect(computeRestartDelayMs(5)).toBe(16_000);
    expect(computeRestartDelayMs(6)).toBe(DEFAULT_RESTART_BACKOFF_CAP_MS);
    expect(computeRestartDelayMs(10)).toBe(DEFAULT_RESTART_BACKOFF_CAP_MS);
  });

  it("restarts only the crashed role, resets counter after 60s uptime, and exits 1 when all roles fail", async () => {
    const { timers, advanceBy } = createFakeTimers();
    const signals = new FakeSignalSource();
    const children: Array<{ role: WorkerClientRole; child: FakeChild }> = [];
    const stdout = createBufferStream();
    const stderr = createBufferStream();

    const runPromise = runSupervisor({
      roles: ["triage", "builder"],
      forwardedArgs: [],
      maxRestarts: 2,
      once: false,
      dryRun: false,
      env: {},
      timers,
      signals,
      stdout: stdout.stream,
      stderr: stderr.stream,
      spawn: (_cmd, args) => {
        const bundle = path.basename(args[0] ?? "");
        const role: WorkerClientRole =
          bundle === "triage-cli.js" ? "triage" : bundle === "reviewer-cli.js" ? "reviewer" : "builder";
        const child = new FakeChild();
        children.push({ role, child });
        return child;
      },
    });

    const firstTriage = must(children.find((c) => c.role === "triage"), "first triage child").child;
    const firstBuilder = must(children.find((c) => c.role === "builder"), "first builder child").child;

    firstTriage.emitClose(1);
    expect(children.filter((c) => c.role === "triage")).toHaveLength(1);
    expect(children.filter((c) => c.role === "builder")).toHaveLength(1);
    advanceBy(1_000);
    expect(children.filter((c) => c.role === "triage")).toHaveLength(2);

    advanceBy(DEFAULT_UPTIME_RESET_MS);
    must(children.filter((c) => c.role === "triage")[1], "second triage child").child.emitClose(1);
    advanceBy(999);
    expect(children.filter((c) => c.role === "triage")).toHaveLength(2);
    advanceBy(1);
    expect(children.filter((c) => c.role === "triage")).toHaveLength(3);

    must(children.filter((c) => c.role === "triage")[2], "third triage child").child.emitClose(1);
    advanceBy(2_000);
    expect(children.filter((c) => c.role === "triage")).toHaveLength(4);
    must(children.filter((c) => c.role === "triage")[3], "fourth triage child").child.emitClose(1);
    expect(stderr.text()).toContain("max restarts (2) reached");

    expect(firstBuilder.killedSignals).toEqual([]);

    firstBuilder.emitClose(1);
    advanceBy(1_000);
    must(children.filter((c) => c.role === "builder")[1], "second builder child").child.emitClose(1);
    advanceBy(2_000);
    must(children.filter((c) => c.role === "builder")[2], "third builder child").child.emitClose(1);

    expect(await runPromise).toBe(1);
  });

  it("disables restarts when --max-restarts 0", async () => {
    const { timers, pendingDelays } = createFakeTimers();
    const signals = new FakeSignalSource();
    const spawned: FakeChild[] = [];

    const runPromise = runSupervisor({
      roles: ["builder"],
      forwardedArgs: [],
      maxRestarts: 0,
      once: false,
      dryRun: false,
      env: {},
      timers,
      signals,
      stdout: createBufferStream().stream,
      stderr: createBufferStream().stream,
      spawn: () => {
        const child = new FakeChild();
        spawned.push(child);
        return child;
      },
    });

    must(spawned[0], "first builder child").emitClose(1);
    expect(pendingDelays()).toEqual([]);
    expect(await runPromise).toBe(1);
    expect(spawned).toHaveLength(1);
  });

  it("cancels pending restart timers, forwards signal, force-kills after 25s drain timeout, and exits 0", async () => {
    const { timers, advanceBy, pendingDelays } = createFakeTimers();
    const signals = new FakeSignalSource();
    const children: FakeChild[] = [];

    const runPromise = runSupervisor({
      roles: ["triage", "builder"],
      forwardedArgs: [],
      maxRestarts: 5,
      once: false,
      dryRun: false,
      env: {},
      timers,
      signals,
      stdout: createBufferStream().stream,
      stderr: createBufferStream().stream,
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
    });

    must(children[0], "triage child").emitClose(1);
    expect(pendingDelays()).toEqual([1_000]);

    signals.emit("SIGTERM");
    expect(must(children[1], "builder child").killedSignals).toEqual(["SIGTERM"]);
    expect(pendingDelays()).toEqual([DEFAULT_SHUTDOWN_GRACE_MS]);

    advanceBy(DEFAULT_SHUTDOWN_GRACE_MS);
    expect(must(children[1], "builder child").killedSignals).toEqual(["SIGTERM", "SIGKILL"]);

    must(children[1], "builder child").emitClose(null, "SIGKILL");
    expect(await runPromise).toBe(0);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("force-kills immediately on a second shutdown signal", async () => {
    const { timers } = createFakeTimers();
    const signals = new FakeSignalSource();
    const children: FakeChild[] = [];

    const runPromise = runSupervisor({
      roles: ["builder"],
      forwardedArgs: [],
      maxRestarts: 5,
      once: false,
      dryRun: false,
      env: {},
      timers,
      signals,
      stdout: createBufferStream().stream,
      stderr: createBufferStream().stream,
      spawn: () => {
        const child = new FakeChild();
        children.push(child);
        return child;
      },
    });

    signals.emit("SIGINT");
    expect(must(children[0], "builder child").killedSignals).toEqual(["SIGINT"]);
    signals.emit("SIGINT");
    expect(must(children[0], "builder child").killedSignals).toEqual(["SIGINT", "SIGKILL"]);

    must(children[0], "builder child").emitClose(null, "SIGKILL");
    expect(await runPromise).toBe(0);
  });

  it("disables restart and aggregates exit codes in --once and --dry-run modes", async () => {
    for (const mode of ["once", "dryRun"] as const) {
      const { timers, pendingDelays } = createFakeTimers();
      const children: FakeChild[] = [];
      const seenArgs: string[][] = [];

      const okRun = runSupervisor({
        roles: ["triage", "builder"],
        forwardedArgs: [mode === "once" ? "--once" : "--dry-run"],
        maxRestarts: 5,
        once: mode === "once",
        dryRun: mode === "dryRun",
        env: {},
        timers,
        signals: new FakeSignalSource(),
        stdout: createBufferStream().stream,
        stderr: createBufferStream().stream,
        spawn: (_cmd, args) => {
          seenArgs.push([...args]);
          const child = new FakeChild();
          children.push(child);
          return child;
        },
      });
      must(children[0], "triage child").emitClose(0);
      must(children[1], "builder child").emitClose(0);
      expect(await okRun).toBe(0);
      expect(seenArgs[0]).toContain(mode === "once" ? "--once" : "--dry-run");
      expect(pendingDelays()).toEqual([]);

      const failChildren: FakeChild[] = [];
      const failRun = runSupervisor({
        roles: ["triage", "builder"],
        forwardedArgs: [],
        maxRestarts: 5,
        once: mode === "once",
        dryRun: mode === "dryRun",
        env: {},
        timers,
        signals: new FakeSignalSource(),
        stdout: createBufferStream().stream,
        stderr: createBufferStream().stream,
        spawn: () => {
          const child = new FakeChild();
          failChildren.push(child);
          return child;
        },
      });
      must(failChildren[0], "triage child").emitClose(0);
      must(failChildren[1], "builder child").emitClose(2);
      expect(await failRun).toBe(1);
    }
  });

  it("integration: spawns real Node child scripts with scrubbed env, prefixed lines, trailing flush, and --once exit code", async () => {
    const distDir = await makeTempDir("pz-sup-int-");
    const mockScript = [
      'const role = process.env.PROJECTZ_DEFAULT_ROLE;',
      'const leaked = [',
      '  "PROJECTZ_TOKEN","PROJECTZ_ROLE","PROJECTZ_ACTOR","PROJECTZ_DEV_ACTOR_ID",',
      '  "PROJECTZ_CLIENT_ID","PROJECTZ_LANE","PROJECTZ_REVIEW_FOCUS","PROJECTZ_REVIEW_ADVISORY",',
      '  "PROJECTZ_RUNTIME","PROJECTZ_AGENT_BIN","PROJECTZ_CUSTOM_CMD","PROJECTZ_MODEL",',
      '  "PROJECTZ_EFFORT","PROJECTZ_SKILL","PROJECTZ_SKILL_PATH","PROJECTZ_MCP_SERVER",',
      '  "PROJECTZ_CONCURRENCY"',
      '].filter((k) => k in process.env);',
      'process.stdout.write(`role=${role} leaked=${leaked.length}\\n`);',
      'process.stdout.write(`args=${process.argv.slice(2).join(",")}\\ntrailing-no-nl`);',
      'process.stderr.write(`err-for-${role}`);',
    ].join("\n");

    for (const file of Object.values(ROLE_BUNDLE_FILES)) {
      await writeFile(path.join(distDir, file), mockScript, "utf8");
    }

    const parentEnv: Record<string, string | undefined> = { PATH: process.env.PATH };
    for (const key of SCRUBBED_CHILD_ENV_VARS) {
      parentEnv[key] = `should_be_scrubbed_${key}`;
    }

    const stdout = createBufferStream();
    const stderr = createBufferStream();
    const code = await runSupervisor({
      roles: ["triage", "builder", "reviewer"],
      forwardedArgs: ["--once", "--dry-run"],
      maxRestarts: 0,
      once: true,
      dryRun: true,
      env: parentEnv,
      distDir,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    expect(code).toBe(0);
    for (const role of ["triage", "builder", "reviewer"] as const) {
      expect(stdout.text()).toContain(`[${role}] role=${role} leaked=0\n`);
      expect(stdout.text()).toContain(`[${role}] args=--once,--dry-run\n`);
      expect(stdout.text()).toContain(`[${role}] trailing-no-nl\n`);
      expect(stderr.text()).toContain(`[${role}] err-for-${role}\n`);
    }
  });
});
