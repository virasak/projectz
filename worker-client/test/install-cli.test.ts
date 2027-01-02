import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { detectSkillPath, parseWorkerCliArgs } from "../src/index";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts/package-cli.sh");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts/install.sh");
const EXPECTED_SKILLS = [
  "projectz-onboard",
  "projectz-pm",
  "projectz-review-gate",
  "projectz-upload-screenshot",
  "projectz-builder",
] as const;

interface StaticServerHandle {
  baseUrl: string;
  close: () => Promise<void>;
}

interface MockWorkerControlPlaneHandle {
  baseUrl: string;
  projectRequests: Array<{ method: string; path: string; authorization: string | undefined }>;
  wsUpgrades: Array<{
    path: string;
    role: string | null;
    authorization: string | undefined;
  }>;
  close: () => Promise<void>;
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length <= 0xffff) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

async function startMockWorkerControlPlane(options: {
  projectId: string;
  projectKey: string;
  projectName: string;
  builderActorId: string;
  builderToken: string;
  reviewerActorId: string;
  reviewerToken: string;
  healthStatus?: number;
  healthVersion?: string | null;
}): Promise<MockWorkerControlPlaneHandle> {
  const healthStatus = options.healthStatus ?? 200;
  const healthVersion = options.healthVersion;
  const projectRequests: MockWorkerControlPlaneHandle["projectRequests"] = [];
  const wsUpgrades: MockWorkerControlPlaneHandle["wsUpgrades"] = [];
  const activeSockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    const reqUrl = (req.url ?? "/").split("?")[0] ?? "/";
    const method = req.method ?? "GET";

    if (method === "GET" && reqUrl === "/api/v1/health") {
      if (healthStatus !== 200) {
        res.writeHead(healthStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "UNAVAILABLE", message: "down" } }));
        return;
      }
      const healthBody: { ok: true; service: string; version?: string } = {
        ok: true,
        service: "agent-pm-control-plane",
      };
      if (typeof healthVersion === "string" && healthVersion.length > 0) {
        healthBody.version = healthVersion;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(healthBody));
      return;
    }

    if (method === "GET" && reqUrl === "/api/v1/config") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ devMode: false }));
      return;
    }

    if (method === "GET" && reqUrl === "/api/v1/projects") {
      const authHeader = req.headers.authorization;
      projectRequests.push({ method, path: reqUrl, authorization: authHeader });
      const valid =
        authHeader === `Bearer ${options.builderToken}` ||
        authHeader === `Bearer ${options.reviewerToken}`;
      if (!valid) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          projects: [
            {
              id: options.projectId,
              key: options.projectKey,
              name: options.projectName,
            },
          ],
        })
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } }));
  });

  server.on("upgrade", (req, socket) => {
    const netSocket = socket as net.Socket;
    activeSockets.add(netSocket);
    netSocket.on("close", () => {
      activeSockets.delete(netSocket);
    });

    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const expectedPath = `/ws/projects/${encodeURIComponent(options.projectId)}/worker`;
    if (parsedUrl.pathname !== expectedPath) {
      netSocket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      netSocket.destroy();
      return;
    }

    const role = parsedUrl.searchParams.get("role");
    const clientId = parsedUrl.searchParams.get("clientId") ?? "client-1";
    const reviewFocus = parsedUrl.searchParams.get("reviewFocus");
    const authHeader = req.headers.authorization;
    wsUpgrades.push({ path: parsedUrl.pathname, role, authorization: authHeader });

    const expectedToken = role === "reviewer" ? options.reviewerToken : options.builderToken;
    if (authHeader !== `Bearer ${expectedToken}`) {
      netSocket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      netSocket.destroy();
      return;
    }

    const wsKeyHeader = req.headers["sec-websocket-key"];
    const wsKey = typeof wsKeyHeader === "string" ? wsKeyHeader : "";
    const accept = createHash("sha1")
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");

    netSocket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );

    const effectiveRole = role === "reviewer" ? "reviewer" : "builder";
    const actorId = effectiveRole === "reviewer" ? options.reviewerActorId : options.builderActorId;
    const registeredPayload = {
      kind: "worker_registered",
      projectId: options.projectId,
      clientId,
      actorId,
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30000,
      heartbeatTimeoutMs: 90000,
      role: effectiveRole,
      reviewFocus: effectiveRole === "reviewer" ? (reviewFocus ?? "code") : null,
      readyTickets: [],
      reviewTickets: [],
    };
    netSocket.write(encodeWsTextFrame(JSON.stringify(registeredPayload)));

    let pending = Buffer.alloc(0);
    let closed = false;
    netSocket.on("data", (chunk: Buffer) => {
      if (closed) {
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const firstByte = pending[0];
        const secondByte = pending[1];
        if (firstByte === undefined || secondByte === undefined) {
          return;
        }
        const opcode = firstByte & 0x0f;
        const isMasked = (secondByte & 0x80) !== 0;
        let payloadLen = secondByte & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (pending.length < 4) {
            return;
          }
          payloadLen = pending.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (pending.length < 10) {
            return;
          }
          const bigLen = pending.readBigUInt64BE(2);
          if (bigLen > BigInt(pending.length)) {
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }
        const frameLen = offset + (isMasked ? 4 : 0) + payloadLen;
        if (pending.length < frameLen) {
          return;
        }
        pending = pending.subarray(frameLen);
        if (opcode === 0x08) {
          closed = true;
          netSocket.write(Buffer.from([0x88, 0x00]));
          netSocket.end();
          return;
        }
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen port");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    projectRequests,
    wsUpgrades,
    close: async () => {
      for (const s of activeSockets) {
        s.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

function buildInstalledCliEnv(fakeHome: string, binDir: string): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("PROJECTZ_") && k !== "PM_ADMIN_TOKEN") {
      clean[k] = v;
    }
  }
  clean.HOME = fakeHome;
  clean.PATH = `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  return clean;
}

async function startStaticDirServer(rootDir: string): Promise<StaticServerHandle> {
  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
    const safeName = path.basename(reqPath);
    if (!safeName || safeName === "." || safeName === ".." || `/${safeName}` !== reqPath) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const filePath = path.join(rootDir, safeName);
    try {
      const content = await readFile(filePath);
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen port");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function runBashWithStdin(
  scriptContent: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd: string }
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-s", "--", ...args], {
      env: options.env,
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.write(scriptContent);
    child.stdin.end();
  });
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

describe("projectz CLI packaging and GitHub Release installer", () => {
  const cleanupDirs: string[] = [];
  const activeServers: StaticServerHandle[] = [];
  let sharedDistRoot = "";
  let releaseV1Dir = "";
  let releaseV2Dir = "";
  let installScriptContent = "";

  beforeAll(async () => {
    sharedDistRoot = await mkdtemp(path.join(os.tmpdir(), "projectz-pkg-suite-"));
    releaseV1Dir = path.join(sharedDistRoot, "v1");
    releaseV2Dir = path.join(sharedDistRoot, "v2");
    installScriptContent = await readFile(INSTALL_SCRIPT, "utf8");

    await execFileAsync(
      "bash",
      [PACKAGE_SCRIPT, "--version", "v0.1.0-test.1", "--out-dir", releaseV1Dir],
      { cwd: REPO_ROOT }
    );
    await execFileAsync("bash", [PACKAGE_SCRIPT, "v0.1.0-test.2", "--out-dir", releaseV2Dir], {
      cwd: REPO_ROOT,
    });
  }, 60_000);

  afterEach(async () => {
    while (activeServers.length > 0) {
      const server = activeServers.pop();
      if (server) {
        await server.close();
      }
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  afterAll(async () => {
    if (sharedDistRoot) {
      await rm(sharedDistRoot, { recursive: true, force: true });
    }
  });

  it("packages standalone CLI bundles, all 5 portable skills with executable bits, VERSION, and SHA256SUMS.txt", async () => {
    const tarballName = "projectz-cli-v0.1.0-test.1.tar.gz";
    const tarballPath = path.join(releaseV1Dir, tarballName);
    const sumsPath = path.join(releaseV1Dir, "SHA256SUMS.txt");

    expect(existsSync(tarballPath)).toBe(true);
    expect(existsSync(sumsPath)).toBe(true);

    const sumsText = (await readFile(sumsPath, "utf8")).trim();
    const expectedHash = await sha256File(tarballPath);
    expect(sumsText).toMatch(new RegExp(`^${expectedHash}\\s+${tarballName}$`));

    const inspectDir = await mkdtemp(path.join(os.tmpdir(), "projectz-inspect-"));
    cleanupDirs.push(inspectDir);
    await execFileAsync("tar", ["-xzf", tarballPath, "-C", inspectDir]);

    expect((await readFile(path.join(inspectDir, "VERSION"), "utf8")).trim()).toBe("v0.1.0-test.1");

    const cliMode = (await stat(path.join(inspectDir, "bin/cli.js"))).mode & 0o777;
    const reviewerMode = (await stat(path.join(inspectDir, "bin/reviewer-cli.js"))).mode & 0o777;
    expect(cliMode & 0o111).toBe(0o111);
    expect(reviewerMode & 0o111).toBe(0o111);

    for (const skill of EXPECTED_SKILLS) {
      expect(existsSync(path.join(inspectDir, "skills", skill, "SKILL.md"))).toBe(true);
    }

    const onboardHelperMode =
      (await stat(path.join(inspectDir, "skills/projectz-onboard/onboard-helper.sh"))).mode & 0o777;
    const uploadHelperMode =
      (await stat(path.join(inspectDir, "skills/projectz-upload-screenshot/upload-screenshot.sh")))
        .mode & 0o777;
    expect(onboardHelperMode & 0o111).toBe(0o111);
    expect(uploadHelperMode & 0o111).toBe(0o111);
  });

  it("installs via piped bash -s -- over local HTTP, runs all 3 binaries outside the repo, upgrades idempotently, and uninstalls safely", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-install-e2e-"));
    cleanupDirs.push(sandbox);

    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    const outsideCwd = path.join(sandbox, "outside-repo");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(outsideCwd, { recursive: true });

    // Seed persistent user config that --uninstall must never touch.
    const configDir = path.join(fakeHome, ".config/projectz");
    await mkdir(configDir, { recursive: true });
    const tokenFile = path.join(configDir, "demo-tokens.json");
    await writeFile(tokenFile, JSON.stringify({ baseUrl: "https://example.com" }), "utf8");

    // Seed an unrelated binary and unrelated skill symlink to confirm --uninstall leaves them intact.
    await mkdir(binDir, { recursive: true });
    const unrelatedBin = path.join(binDir, "unrelated-tool");
    await writeFile(unrelatedBin, "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
    const claudeSkillsDir = path.join(fakeHome, ".claude/skills");
    await mkdir(claudeSkillsDir, { recursive: true });
    const unrelatedSkillTarget = path.join(sandbox, "other-skill");
    await mkdir(unrelatedSkillTarget, { recursive: true });
    const unrelatedSkillLink = path.join(claudeSkillsDir, "other-skill");
    await symlink(unrelatedSkillTarget, unrelatedSkillLink);

    const v1Server = await startStaticDirServer(releaseV1Dir);
    activeServers.push(v1Server);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };

    // 1. Install v1 through stdin pipe (simulating curl -fsSL ... | bash -s -- ...)
    const installV1 = await runBashWithStdin(
      installScriptContent,
      [
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        v1Server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "all",
      ],
      { env: baseEnv, cwd: outsideCwd }
    );
    expect(installV1.code, installV1.stderr).toBe(0);
    expect(installV1.stdout).toContain("v0.1.0-test.1");
    expect(installV1.stdout).toContain("not on your PATH");

    // Verify executable symlinks exist and point into installDir
    for (const binName of ["projectz-builder", "projectz-reviewer", "projectz-onboard"]) {
      const linkPath = path.join(binDir, binName);
      expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
      expect(await readlink(linkPath)).toContain(installDir);
    }

    // Verify all 5 portable skills linked into antigravity, claude, codex, and grok
    const harnessDirs = [
      path.join(fakeHome, ".gemini/config/skills"),
      path.join(fakeHome, ".claude/skills"),
      path.join(fakeHome, ".codex/skills"),
      path.join(fakeHome, ".grok/skills"),
    ];
    for (const hdir of harnessDirs) {
      for (const skill of EXPECTED_SKILLS) {
        const dest = path.join(hdir, skill);
        expect((await lstat(dest)).isSymbolicLink()).toBe(true);
        expect(await readlink(dest)).toBe(path.join(installDir, "skills", skill));
      }
    }

    // 2. Run installed binaries outside the repo (--help and --version / -v)
    const workerHelp = await execFileAsync(path.join(binDir, "projectz-builder"), ["--help"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(workerHelp.stdout).toContain("Usage: projectz-builder");
    expect(workerHelp.stdout).toContain("-v, --version");

    const workerVersion = await execFileAsync(path.join(binDir, "projectz-builder"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(workerVersion.stdout.trim()).toBe("v0.1.0-test.1");

    const workerShortVersion = await execFileAsync(path.join(binDir, "projectz-builder"), ["-v"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(workerShortVersion.stdout.trim()).toBe("v0.1.0-test.1");

    const reviewerHelp = await execFileAsync(path.join(binDir, "projectz-reviewer"), ["--help"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(reviewerHelp.stdout).toContain("projectz-reviewer");

    const reviewerVersion = await execFileAsync(
      path.join(binDir, "projectz-reviewer"),
      ["--version"],
      { cwd: outsideCwd, env: baseEnv }
    );
    expect(reviewerVersion.stdout.trim()).toBe("v0.1.0-test.1");

    const pmHelp = await execFileAsync(path.join(binDir, "projectz-triage"), ["--help"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(pmHelp.stdout).toContain("projectz-triage");

    const pmVersion = await execFileAsync(path.join(binDir, "projectz-triage"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(pmVersion.stdout.trim()).toBe("v0.1.0-test.1");

    const supHelp = await execFileAsync(path.join(binDir, "projectz-worker"), ["--help"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(supHelp.stdout).toContain("projectz-worker");

    const supVersion = await execFileAsync(path.join(binDir, "projectz-worker"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(supVersion.stdout.trim()).toBe("v0.1.0-test.1");

    const onboardHelp = await execFileAsync(path.join(binDir, "projectz-onboard"), ["--help"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(onboardHelp.stdout).toContain("link-skills");

    const onboardVersion = await execFileAsync(
      path.join(binDir, "projectz-onboard"),
      ["--version"],
      { cwd: outsideCwd, env: baseEnv }
    );
    expect(onboardVersion.stdout.trim()).toBe("v0.1.0-test.1");

    // 3. Idempotent re-install of v1 with binDir on PATH (no PATH warning)
    const reinstallV1 = await execFileAsync(
      "bash",
      [
        INSTALL_SCRIPT,
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        v1Server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "all",
      ],
      {
        cwd: outsideCwd,
        env: { ...baseEnv, PATH: `${binDir}:${baseEnv.PATH ?? ""}` },
      }
    );
    expect(reinstallV1.stdout).not.toContain("not on your PATH");

    // 4. Upgrade in-place from v1 to v2 and verify symlinks + version update
    const v2Server = await startStaticDirServer(releaseV2Dir);
    activeServers.push(v2Server);

    const upgradeV2 = await execFileAsync(
      "bash",
      [
        INSTALL_SCRIPT,
        "--version",
        "v0.1.0-test.2",
        "--base-url",
        v2Server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "all",
      ],
      { cwd: outsideCwd, env: baseEnv }
    );
    expect(upgradeV2.stdout).toContain("v0.1.0-test.2");

    const workerV2 = await execFileAsync(path.join(binDir, "projectz-builder"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(workerV2.stdout.trim()).toBe("v0.1.0-test.2");

    const reviewerV2 = await execFileAsync(path.join(binDir, "projectz-reviewer"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(reviewerV2.stdout.trim()).toBe("v0.1.0-test.2");

    const pmV2 = await execFileAsync(path.join(binDir, "projectz-triage"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(pmV2.stdout.trim()).toBe("v0.1.0-test.2");

    const supV2 = await execFileAsync(path.join(binDir, "projectz-worker"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(supV2.stdout.trim()).toBe("v0.1.0-test.2");

    const onboardV2 = await execFileAsync(path.join(binDir, "projectz-onboard"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(onboardV2.stdout.trim()).toBe("v0.1.0-test.2");

    for (const hdir of harnessDirs) {
      for (const skill of EXPECTED_SKILLS) {
        const dest = path.join(hdir, skill);
        expect(existsSync(path.join(dest, "SKILL.md"))).toBe(true);
      }
    }

    // 5. Uninstall and verify cleanup + preservation of ~/.config/projectz/ and unrelated files
    const uninstallRes = await execFileAsync(
      "bash",
      [INSTALL_SCRIPT, "--uninstall", "--bin-dir", binDir, "--install-dir", installDir],
      { cwd: outsideCwd, env: baseEnv }
    );
    expect(uninstallRes.stdout).toContain("bin links removed:   5");
    expect(uninstallRes.stdout).toContain("skill links removed: 20");
    expect(uninstallRes.stdout).toContain("install dir removed: yes");

    expect(existsSync(installDir)).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-worker"))).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-builder"))).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-reviewer"))).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-triage"))).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-onboard"))).toBe(false);
    expect(existsSync(unrelatedBin)).toBe(true);
    expect(existsSync(unrelatedSkillLink)).toBe(true);
    expect(existsSync(tokenFile)).toBe(true);

    for (const hdir of harnessDirs) {
      for (const skill of EXPECTED_SKILLS) {
        expect(existsSync(path.join(hdir, skill))).toBe(false);
      }
    }
  }, 60_000);

  it("rejects tampered tarballs, missing checksum entries, and invalid flags before mutating install dir", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-tamper-"));
    cleanupDirs.push(sandbox);

    const tamperedDir = path.join(sandbox, "tampered-release");
    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    await mkdir(tamperedDir, { recursive: true });
    await mkdir(fakeHome, { recursive: true });

    const tarballName = "projectz-cli-v0.1.0-test.1.tar.gz";
    const validTarball = await readFile(path.join(releaseV1Dir, tarballName));
    const validSums = await readFile(path.join(releaseV1Dir, "SHA256SUMS.txt"), "utf8");

    // Flip last byte of tarball while keeping original SHA256SUMS.txt
    const corrupted = Buffer.from(validTarball);
    const lastIdx = corrupted.length - 1;
    corrupted[lastIdx] = (corrupted[lastIdx] ?? 0) ^ 0xff;
    await writeFile(path.join(tamperedDir, tarballName), corrupted);
    await writeFile(path.join(tamperedDir, "SHA256SUMS.txt"), validSums, "utf8");

    const tamperServer = await startStaticDirServer(tamperedDir);
    activeServers.push(tamperServer);

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome };

    const mismatch = await runBashWithStdin(
      installScriptContent,
      [
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        tamperServer.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
      ],
      { env, cwd: sandbox }
    );
    expect(mismatch.code).not.toBe(0);
    expect(mismatch.stderr).toContain("SHA-256 checksum mismatch");
    expect(existsSync(installDir)).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-builder"))).toBe(false);

    // Replace SHA256SUMS.txt with unrelated filename
    await writeFile(path.join(tamperedDir, tarballName), validTarball);
    await writeFile(
      path.join(tamperedDir, "SHA256SUMS.txt"),
      `${"a".repeat(64)}  some-other-file.tar.gz\n`,
      "utf8"
    );

    const missingEntry = await runBashWithStdin(
      installScriptContent,
      [
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        tamperServer.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
      ],
      { env, cwd: sandbox }
    );
    expect(missingEntry.code).not.toBe(0);
    expect(missingEntry.stderr).toContain("not found in SHA256SUMS.txt");
    expect(existsSync(installDir)).toBe(false);

    // Reject path traversal and unsafe install-dir values
    const badVersion = await runBashWithStdin(
      installScriptContent,
      ["--version", "../v1.0.0", "--bin-dir", binDir, "--install-dir", installDir],
      { env, cwd: sandbox }
    );
    expect(badVersion.code).not.toBe(0);
    expect(badVersion.stderr).toContain("invalid --version");

    const badRepo = await runBashWithStdin(
      installScriptContent,
      ["--repo", "org/../evil", "--bin-dir", binDir, "--install-dir", installDir],
      { env, cwd: sandbox }
    );
    expect(badRepo.code).not.toBe(0);
    expect(badRepo.stderr).toContain("invalid --repo");

    const unsafeUninstallHome = await runBashWithStdin(
      installScriptContent,
      ["--uninstall", "--bin-dir", binDir, "--install-dir", fakeHome],
      { env, cwd: sandbox }
    );
    expect(unsafeUninstallHome.code).not.toBe(0);
    expect(unsafeUninstallHome.stderr).toContain("unsafe --install-dir");

    const unsafeUninstallRoot = await runBashWithStdin(
      installScriptContent,
      ["--uninstall", "--bin-dir", binDir, "--install-dir", "/"],
      { env, cwd: sandbox }
    );
    expect(unsafeUninstallRoot.code).not.toBe(0);
    expect(unsafeUninstallRoot.stderr).toContain("unsafe --install-dir");
  });

  it("supports --harness none without creating harness skill symlinks", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-no-harness-"));
    cleanupDirs.push(sandbox);

    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    await mkdir(fakeHome, { recursive: true });

    const server = await startStaticDirServer(releaseV1Dir);
    activeServers.push(server);

    const res = await execFileAsync(
      "bash",
      [
        INSTALL_SCRIPT,
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "none",
      ],
      { cwd: sandbox, env: { ...process.env, HOME: fakeHome } }
    );
    expect(res.stdout).toContain("skipped (--harness none)");
    expect(existsSync(path.join(fakeHome, ".claude/skills"))).toBe(false);
    expect(existsSync(path.join(fakeHome, ".codex/skills"))).toBe(false);
    expect(existsSync(path.join(fakeHome, ".gemini/config/skills"))).toBe(false);
    expect(existsSync(path.join(fakeHome, ".grok/skills"))).toBe(false);
  });

  it("supports --harness grok install and removes ~/.grok/skills symlinks on --uninstall", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-grok-harness-"));
    cleanupDirs.push(sandbox);

    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    await mkdir(fakeHome, { recursive: true });

    const server = await startStaticDirServer(releaseV1Dir);
    activeServers.push(server);

    const installRes = await execFileAsync(
      "bash",
      [
        INSTALL_SCRIPT,
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "grok",
      ],
      { cwd: sandbox, env: { ...process.env, HOME: fakeHome } }
    );
    expect(installRes.stdout).toContain("harness=grok skill=projectz-builder");
    expect(installRes.stdout).toContain("skills:      linked (grok)");

    const grokSkillsDir = path.join(fakeHome, ".grok/skills");
    for (const skill of EXPECTED_SKILLS) {
      const dest = path.join(grokSkillsDir, skill);
      expect((await lstat(dest)).isSymbolicLink()).toBe(true);
      expect(await readlink(dest)).toBe(path.join(installDir, "skills", skill));
    }
    expect(existsSync(path.join(fakeHome, ".claude/skills"))).toBe(false);
    expect(existsSync(path.join(fakeHome, ".codex/skills"))).toBe(false);
    expect(existsSync(path.join(fakeHome, ".gemini/config/skills"))).toBe(false);

    const uninstallRes = await execFileAsync(
      "bash",
      [INSTALL_SCRIPT, "--uninstall", "--bin-dir", binDir, "--install-dir", installDir],
      { cwd: sandbox, env: { ...process.env, HOME: fakeHome } }
    );
    expect(uninstallRes.stdout).toContain("skill links removed: 5");
    for (const skill of EXPECTED_SKILLS) {
      expect(existsSync(path.join(grokSkillsDir, skill))).toBe(false);
    }
  });

  it("resolves detectSkillPath fallback chain (repoDir -> CLI realpath sibling -> PROJECTZ_INSTALL_DIR / HOME) and repo CLI --version fallback", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-skill-fallback-"));
    cleanupDirs.push(sandbox);

    const emptyRepo = path.join(sandbox, "empty-repo");
    const fakeInstall = path.join(sandbox, "installed");
    const fakeBinDir = path.join(sandbox, "bin");
    const fakeHome = path.join(sandbox, "home");
    await mkdir(emptyRepo, { recursive: true });
    await mkdir(path.join(fakeInstall, "bin"), { recursive: true });
    await mkdir(path.join(fakeInstall, "skills/projectz-builder"), { recursive: true });
    await mkdir(path.join(fakeInstall, "skills/projectz-review-gate"), { recursive: true });
    await mkdir(fakeBinDir, { recursive: true });
    await mkdir(path.join(fakeHome, ".local/share/projectz/skills/projectz-builder"), {
      recursive: true,
    });

    const realEntry = path.join(fakeInstall, "bin/cli.js");
    await writeFile(realEntry, "// cli\n", "utf8");
    const symlinkedEntry = path.join(fakeBinDir, "projectz-builder");
    await symlink(realEntry, symlinkedEntry);

    const siblingSkillFile = path.join(fakeInstall, "skills/projectz-builder/SKILL.md");
    await writeFile(siblingSkillFile, "# Worker skill\n", "utf8");
    const siblingReviewFile = path.join(fakeInstall, "skills/projectz-review-gate/SKILL.md");
    await writeFile(siblingReviewFile, "# Review skill\n", "utf8");
    const homeSkillFile = path.join(
      fakeHome,
      ".local/share/projectz/skills/projectz-builder/SKILL.md"
    );
    await writeFile(homeSkillFile, "# Home worker skill\n", "utf8");

    // 1. Sibling skills resolved via symlinked CLI bundle realpath
    expect(
      detectSkillPath(emptyRepo, "projectz-builder", {
        entryPath: symlinkedEntry,
        env: {},
      })
    ).toBe(siblingSkillFile);
    expect(
      detectSkillPath(emptyRepo, "projectz-review-gate", {
        entryPath: symlinkedEntry,
        env: {},
      })
    ).toBe(siblingReviewFile);

    // 2. Fallback to PROJECTZ_INSTALL_DIR when repoDir and CLI sibling lack skills
    const orphanEntry = path.join(sandbox, "orphan/cli.js");
    await mkdir(path.dirname(orphanEntry), { recursive: true });
    await writeFile(orphanEntry, "// orphan\n", "utf8");

    expect(
      detectSkillPath(emptyRepo, "projectz-builder", {
        entryPath: orphanEntry,
        env: { PROJECTZ_INSTALL_DIR: fakeInstall },
      })
    ).toBe(siblingSkillFile);

    // 3. Fallback to ${HOME}/.local/share/projectz when PROJECTZ_INSTALL_DIR is unset
    expect(
      detectSkillPath(emptyRepo, "projectz-builder", {
        entryPath: orphanEntry,
        env: { HOME: fakeHome },
      })
    ).toBe(homeSkillFile);

    // 4. parseWorkerCliArgs respects env PROJECTZ_INSTALL_DIR / HOME fallback
    const parsed = parseWorkerCliArgs(
      ["--url", "https://projectz.example.com", "--project", "PROJ", "--repo-dir", emptyRepo],
      { PROJECTZ_INSTALL_DIR: fakeInstall }
    );
    expect(parsed.help).toBe(false);
    if (!parsed.help) {
      expect(parsed.config.skillPath).toBe(siblingSkillFile);
    }

    // 5. Built repo bundle falls back to package.json version when sibling VERSION does not exist
    const pkg = z
      .object({ version: z.string() })
      .parse(JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")));
    const repoCliVersion = await execFileAsync(
      process.execPath,
      [path.join(REPO_ROOT, "worker-client/dist/cli.js"), "--version"],
      { cwd: emptyRepo }
    );
    expect(repoCliVersion.stdout.trim()).toBe(`v${pkg.version}`);

    const isolatedEnv = {
      PATH: process.env.PATH ?? "",
      HOME: fakeHome,
      PROJECTZ_CONFIG_DIR: path.join(fakeHome, ".config/projectz"),
    };
    for (const flag of ["--no-qr", "--connect"]) {
      const setupBoolVersion = await execFileAsync(
        process.execPath,
        [path.join(REPO_ROOT, "worker-client/dist/cli.js"), "setup", flag, "--version"],
        { cwd: emptyRepo, env: isolatedEnv }
      );
      expect(setupBoolVersion.stdout.trim()).toBe(`v${pkg.version}`);
    }

    let setupValueFlagError: unknown;
    try {
      await execFileAsync(
        process.execPath,
        [path.join(REPO_ROOT, "worker-client/dist/cli.js"), "setup", "--name", "--version"],
        { cwd: emptyRepo, env: isolatedEnv }
      );
    } catch (error) {
      setupValueFlagError = error;
    }
    expect(setupValueFlagError).toBeDefined();
    const errWithOutput = setupValueFlagError as {
      code?: number | string;
      stdout?: string;
    };
    expect(errWithOutput.code).not.toBe(0);
    expect((errWithOutput.stdout ?? "").trim()).not.toBe(`v${pkg.version}`);
  });

  it("runs installed projectz-onboard, projectz-builder, and projectz-reviewer with zero config args from a nested repo subdir", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-zero-arg-e2e-"));
    cleanupDirs.push(sandbox);

    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    const targetRepo = path.join(sandbox, "target-repo");
    const nestedSubDir = path.join(targetRepo, "sub/dir");
    const configDir = path.join(fakeHome, ".config/projectz");

    await mkdir(fakeHome, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await mkdir(path.join(targetRepo, ".git"), { recursive: true });
    await mkdir(path.join(targetRepo, ".agent"), { recursive: true });
    await mkdir(nestedSubDir, { recursive: true });

    const builderToken = "apm_e2e_builder_tok_123";
    const reviewerToken = "apm_e2e_reviewer_tok_456";
    const mockControlPlane = await startMockWorkerControlPlane({
      projectId: "proj_e2e_1",
      projectKey: "E2E",
      projectName: "E2E Demo Project",
      builderActorId: "e2e-builder",
      builderToken,
      reviewerActorId: "e2e-reviewer",
      reviewerToken,
    });
    activeServers.push(mockControlPlane);

    const releaseServer = await startStaticDirServer(releaseV1Dir);
    activeServers.push(releaseServer);

    const cliEnv = buildInstalledCliEnv(fakeHome, binDir);

    const installRes = await runBashWithStdin(
      installScriptContent,
      [
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        releaseServer.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "none",
      ],
      { env: cliEnv, cwd: sandbox }
    );
    expect(installRes.code, installRes.stderr).toBe(0);

    await writeFile(
      path.join(targetRepo, ".agent/orchestrate.md"),
      [
        `- Projectz URL: \`${mockControlPlane.baseUrl}\``,
        "- Projectz project ID: `proj_e2e_1`",
        "- Projectz project key: `E2E`",
        "- Projectz slug: `e2e-demo`",
        "- Default branch: `main`",
      ].join("\n"),
      "utf8"
    );

    await writeFile(
      path.join(configDir, "e2e-demo-tokens.json"),
      JSON.stringify(
        {
          baseUrl: mockControlPlane.baseUrl,
          projectId: "proj_e2e_1",
          actors: {
            "e2e-triage": { id: "e2e-triage", role: "triage_agent", token: "apm_e2e_triage_tok" },
            "e2e-builder": { id: "e2e-builder", role: "builder_agent", token: builderToken },
            "e2e-reviewer": { id: "e2e-reviewer", role: "reviewer_agent", token: reviewerToken },
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    const showCfgRes = await execFileAsync(
      path.join(binDir, "projectz-onboard"),
      ["show-config", "--json"],
      { cwd: nestedSubDir, env: cliEnv }
    );
    const parsedShowCfg = z
      .object({
        url: z.string(),
        projectId: z.string(),
        slug: z.string(),
        repoDir: z.string(),
        hasBuilderToken: z.boolean(),
        hasReviewerToken: z.boolean(),
      })
      .parse(JSON.parse(showCfgRes.stdout));
    expect(parsedShowCfg.url).toBe(mockControlPlane.baseUrl);
    expect(parsedShowCfg.projectId).toBe("proj_e2e_1");
    expect(parsedShowCfg.slug).toBe("e2e-demo");
    expect(parsedShowCfg.repoDir).toBe(targetRepo);
    expect(parsedShowCfg.hasBuilderToken).toBe(true);
    expect(parsedShowCfg.hasReviewerToken).toBe(true);

    const checkRes = await execFileAsync(path.join(binDir, "projectz-onboard"), ["check"], {
      cwd: nestedSubDir,
      env: cliEnv,
    });
    expect(checkRes.stdout.trim()).toBe("health=ok service=agent-pm-control-plane devMode=false");

    // Startup rejects a missing default runtime before dry-run registration.
    // CI does not ship agy, and binDir is first on PATH, so a stub satisfies
    // the executable check without a model probe or a real agent.
    const agyStub = path.join(binDir, "agy");
    await writeFile(agyStub, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(agyStub, 0o755);

    const workerRes = await execFileAsync(
      path.join(binDir, "projectz-builder"),
      ["--dry-run", "--once", "--poll-fallback-ms", "0"],
      { cwd: nestedSubDir, env: cliEnv }
    );
    expect(workerRes.stdout).toMatch(/INFO\s+worker_registered\b.*\bactorId=e2e-builder\b/);

    const reviewerRes = await execFileAsync(
      path.join(binDir, "projectz-reviewer"),
      ["--dry-run", "--once", "--poll-fallback-ms", "0"],
      { cwd: nestedSubDir, env: cliEnv }
    );
    expect(reviewerRes.stdout).toMatch(/INFO\s+worker_registered\b.*\bactorId=e2e-reviewer\b/);

    expect(mockControlPlane.projectRequests).toEqual([
      { method: "GET", path: "/api/v1/projects", authorization: `Bearer ${builderToken}` },
      { method: "GET", path: "/api/v1/projects", authorization: `Bearer ${reviewerToken}` },
    ]);
    expect(mockControlPlane.wsUpgrades).toEqual([
      {
        path: "/ws/projects/proj_e2e_1/worker",
        role: "builder",
        authorization: `Bearer ${builderToken}`,
      },
      {
        path: "/ws/projects/proj_e2e_1/worker",
        role: "reviewer",
        authorization: `Bearer ${reviewerToken}`,
      },
    ]);
  }, 60_000);

  it("passes explicit curl timeouts on all downloads and surfaces link-skills output", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-install-timeouts-"));
    cleanupDirs.push(sandbox);

    const fakeHome = path.join(sandbox, "home");
    const fakeBin = path.join(sandbox, "fake-bin");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    const curlLogPath = path.join(sandbox, "curl-calls.log");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(fakeBin, { recursive: true });

    const tarballName = "projectz-cli-v0.1.0-test.1.tar.gz";
    const fakeCurlPath = path.join(fakeBin, "curl");
    await writeFile(
      fakeCurlPath,
      `${[
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'printf "%s\\n" "$*" >> "$FAKE_CURL_LOG"',
        'out_file=""',
        'url=""',
        "while [[ $# -gt 0 ]]; do",
        '  case "$1" in',
        '    -o) out_file="$2"; shift 2 ;;',
        "    -H) shift 2 ;;",
        '    http://*|https://*) url="$1"; shift ;;',
        "    *) shift ;;",
        "  esac",
        "done",
        'case "$url" in',
        '  */releases/latest) printf \'{"tag_name":"v0.1.0-test.1"}\\n\' > "$out_file" ;;',
        `  */${tarballName}) cp "$FAKE_TARBALL_SRC" "$out_file" ;;`,
        '  */SHA256SUMS.txt) cp "$FAKE_SUMS_SRC" "$out_file" ;;',
        '  *) echo "Unexpected fake curl URL: $url" >&2; exit 1 ;;',
        "esac",
      ].join("\n")}\n`,
      "utf8"
    );
    await chmod(fakeCurlPath, 0o755);

    const res = await execFileAsync(
      "bash",
      [INSTALL_SCRIPT, "--bin-dir", binDir, "--install-dir", installDir, "--harness", "antigravity"],
      {
        cwd: sandbox,
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          FAKE_CURL_LOG: curlLogPath,
          FAKE_TARBALL_SRC: path.join(releaseV1Dir, tarballName),
          FAKE_SUMS_SRC: path.join(releaseV1Dir, "SHA256SUMS.txt"),
        },
      }
    );

    const curlCalls = (await readFile(curlLogPath, "utf8"))
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);
    expect(curlCalls).toHaveLength(3);

    const latestCall = curlCalls.find((line) => line.includes("/releases/latest"));
    const tarballCall = curlCalls.find((line) => line.includes(tarballName));
    const sumsCall = curlCalls.find((line) => line.includes("SHA256SUMS.txt"));

    expect(latestCall).toContain("--connect-timeout 15 --max-time 60");
    expect(tarballCall).toContain("--connect-timeout 15 --max-time 300");
    expect(sumsCall).toContain("--connect-timeout 15 --max-time 60");

    expect(res.stdout).toContain("harness=antigravity skill=projectz-builder");
    expect(res.stdout).toContain("status=created");
    expect(res.stdout).toContain("skills:      linked (antigravity)");
  });

  it("warns when the packaged CLI bundle is behind the control plane", async () => {
    const extractDir = await mkdtemp(path.join(os.tmpdir(), "projectz-pkg-skew-"));
    cleanupDirs.push(extractDir);
    const tarball = path.join(releaseV1Dir, "projectz-cli-v0.1.0-test.1.tar.gz");
    await execFileAsync("tar", ["-xzf", tarball, "-C", extractDir]);
    const helper = path.join(extractDir, "skills/projectz-onboard/onboard-helper.sh");
    const mockOptions = {
      projectId: "proj_e2e_1",
      projectKey: "E2E",
      projectName: "E2E",
      builderActorId: "e2e-builder",
      builderToken: "apm_builder",
      reviewerActorId: "e2e-reviewer",
      reviewerToken: "apm_reviewer",
    };

    const behind = await startMockWorkerControlPlane({
      ...mockOptions,
      healthVersion: "v0.9.0",
    });
    activeServers.push({ baseUrl: behind.baseUrl, close: behind.close });
    const behindRes = await execFileAsync("bash", [helper, "check", "--url", behind.baseUrl]);
    expect(behindRes.stdout.trim()).toBe(
      "health=ok service=agent-pm-control-plane devMode=false version=v0.9.0"
    );
    expect(behindRes.stderr).toContain(
      "Warning: local CLI v0.1.0-test.1 is behind control plane v0.9.0. Upgrade projectz-worker, projectz-builder, projectz-reviewer, projectz-triage, and projectz-onboard together."
    );

    const same = await startMockWorkerControlPlane({
      ...mockOptions,
      healthVersion: "v0.1.0-test.1",
    });
    activeServers.push({ baseUrl: same.baseUrl, close: same.close });
    const sameRes = await execFileAsync("bash", [helper, "check", "--url", same.baseUrl]);
    expect(sameRes.stdout).toContain("version=v0.1.0-test.1");
    expect(sameRes.stderr).not.toContain("Warning:");

    const legacy = await startMockWorkerControlPlane(mockOptions);
    activeServers.push({ baseUrl: legacy.baseUrl, close: legacy.close });
    const legacyRes = await execFileAsync("bash", [helper, "check", "--url", legacy.baseUrl]);
    expect(legacyRes.stdout.trim()).toBe("health=ok service=agent-pm-control-plane devMode=false");
    expect(legacyRes.stderr).not.toContain("Warning:");

    const down = await startMockWorkerControlPlane({ ...mockOptions, healthStatus: 503 });
    activeServers.push({ baseUrl: down.baseUrl, close: down.close });
    await expect(
      execFileAsync("bash", [helper, "check", "--url", down.baseUrl])
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("HTTP 503"),
    });
  });
});
