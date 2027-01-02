import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ProjectzProjectFileConfigSchema, resolveProjectzConfig } from "../src/project-config";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const ONBOARD_HELPER_PATH = path.join(REPO_ROOT, "skills/projectz-onboard/onboard-helper.sh");
const UPLOAD_SCRIPT_PATH = path.join(
  REPO_ROOT,
  "skills/projectz-upload-screenshot/upload-screenshot.sh"
);

const ShowConfigJsonSchema = z.object({
  url: z.string().nullable(),
  projectId: z.string().nullable(),
  projectKey: z.string().nullable(),
  slug: z.string().nullable(),
  tokenFile: z.string().nullable(),
  hasTriageToken: z.boolean(),
  hasBuilderToken: z.boolean(),
  baseBranch: z.string().nullable(),
  harness: z.string().nullable(),
  runtime: z.string().nullable(),
  builderRuntime: z.string().nullable(),
  reviewerRuntime: z.string().nullable(),
  triageRuntime: z.string().nullable(),
  serverPrefix: z.string().nullable(),
  triageActor: z.string().nullable(),
  builderActor: z.string().nullable(),
  repoDir: z.string(),
  configDir: z.string().nullable(),
  sources: z.object({
    projectRoot: z.string().nullable(),
    gitRoot: z.string().nullable(),
    projectJsonPath: z.string().nullable(),
    orchestratePath: z.string().nullable(),
    globalConfigPath: z.string().nullable(),
    matchedGlobalProjectKey: z.string().nullable(),
    tokenFile: z.string().nullable(),
  }),
});

const UploadResolvedSchema = z.object({
  configDir: z.string().nullable(),
  url: z.string().nullable(),
  token: z.string().nullable(),
});

interface ParitySnapshot {
  ts: ReturnType<typeof resolveProjectzConfig>;
  onboard: z.infer<typeof ShowConfigJsonSchema>;
  upload: z.infer<typeof UploadResolvedSchema>;
}

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeSandbox(): Promise<{
  root: string;
  homeDir: string;
  defaultConfigDir: string;
  repoDir: string;
  nestedDir: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "projectz-config-parity-"));
  cleanupDirs.push(root);
  const homeDir = path.join(root, "home");
  const defaultConfigDir = path.join(homeDir, ".config", "projectz");
  const repoDir = path.join(root, "repo");
  const nestedDir = path.join(repoDir, "packages", "app", "src");
  await mkdir(defaultConfigDir, { recursive: true });
  await mkdir(path.join(repoDir, ".git"), { recursive: true });
  await mkdir(path.join(repoDir, ".agent"), { recursive: true });
  await mkdir(nestedDir, { recursive: true });
  return { root, homeDir, defaultConfigDir, repoDir, nestedDir };
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function buildIsolatedEnv(homeDir: string, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: homeDir,
    ...overrides,
  };
}

let cachedUploadSourceWithoutMain: string | undefined;

async function getUploadSourceWithoutMain(): Promise<string> {
  if (cachedUploadSourceWithoutMain !== undefined) {
    return cachedUploadSourceWithoutMain;
  }
  const source = await readFile(UPLOAD_SCRIPT_PATH, "utf8");
  const stripped = source.replace(/\nmain "\$@"\s*$/, "\n");
  if (stripped === source) {
    throw new Error("Expected upload-screenshot.sh to end with main \"$@\"");
  }
  cachedUploadSourceWithoutMain = stripped;
  return stripped;
}

async function runOnboardShowConfig(
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<z.infer<typeof ShowConfigJsonSchema>> {
  const { stdout } = await execFileAsync("bash", [ONBOARD_HELPER_PATH, "show-config", "--json"], {
    cwd,
    env,
  });
  return ShowConfigJsonSchema.parse(JSON.parse(stdout));
}

async function runUploadResolver(
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<z.infer<typeof UploadResolvedSchema>> {
  const scriptBody = await getUploadSourceWithoutMain();
  const harness = [
    scriptBody,
    'RESOLVED_CONFIG_DIR="${PROJECTZ_CONFIG_DIR:-${HOME}/.config/projectz}"',
    'resolve_from_project_and_global_config "$RESOLVED_CONFIG_DIR"',
    'OUT_CONFIG_DIR="$RESOLVED_CONFIG_DIR" OUT_URL="${PROJECTZ_URL:-}" OUT_TOKEN="${PROJECTZ_TOKEN:-}" node -e \'process.stdout.write(JSON.stringify({ configDir: process.env.OUT_CONFIG_DIR || null, url: process.env.OUT_URL || null, token: process.env.OUT_TOKEN || null }))\'',
  ].join("\n");
  const { stdout } = await execFileAsync("bash", ["-c", harness], {
    cwd,
    env,
  });
  return UploadResolvedSchema.parse(JSON.parse(stdout));
}

async function resolveAllThree(
  cwd: string,
  homeDir: string,
  envOverrides: Record<string, string> = {}
): Promise<ParitySnapshot> {
  const env = buildIsolatedEnv(homeDir, envOverrides);
  const ts = resolveProjectzConfig({
    env: env as Record<string, string | undefined>,
    cwd,
    useHostHomeFallback: false,
  });
  const [onboard, upload] = await Promise.all([
    runOnboardShowConfig(cwd, env),
    runUploadResolver(cwd, env),
  ]);
  return { ts, onboard, upload };
}

function expectThreeWayParity(snapshot: ParitySnapshot): void {
  expect(snapshot.onboard.configDir).toBe(snapshot.ts.configDir ?? null);
  expect(snapshot.upload.configDir).toBe(snapshot.ts.configDir ?? null);

  expect(snapshot.onboard.url).toBe(snapshot.ts.url ?? null);
  expect(snapshot.upload.url).toBe(snapshot.ts.url ?? null);

  expect(snapshot.onboard.hasBuilderToken).toBe(snapshot.ts.token !== undefined);
  expect(snapshot.upload.token).toBe(snapshot.ts.token ?? null);
}

describe("config resolver parity across worker-client, onboard-helper.sh, and upload-screenshot.sh", () => {
  it("keeps shell helpers standalone without importing worker-client dist", async () => {
    const [onboardSrc, uploadSrc] = await Promise.all([
      readFile(ONBOARD_HELPER_PATH, "utf8"),
      readFile(UPLOAD_SCRIPT_PATH, "utf8"),
    ]);
    for (const src of [onboardSrc, uploadSrc]) {
      expect(src).not.toContain("worker-client/dist");
      expect(src).not.toContain("worker-client/src");
    }
  });

  it("matches .projectz.json > .agent/projectz.json > .agent/orchestrate.md precedence when walking up", async () => {
    const sandbox = await makeSandbox();

    await writeJson(path.join(sandbox.defaultConfigDir, "dot-tokens.json"), {
      baseUrl: "https://dot.example.com",
      projectId: "proj_dot",
      actors: {
        "dot-builder": { role: "builder_agent", token: "tok_dot_builder" },
      },
    });
    await writeJson(path.join(sandbox.defaultConfigDir, "agent-tokens.json"), {
      baseUrl: "https://agent.example.com",
      projectId: "proj_agent",
      actors: {
        "agent-builder": { role: "builder_agent", token: "tok_agent_builder" },
      },
    });
    await writeJson(path.join(sandbox.defaultConfigDir, "orch-tokens.json"), {
      baseUrl: "https://orch.example.com",
      projectId: "proj_orch",
      actors: {
        "orch-builder": { role: "builder_agent", token: "tok_orch_builder" },
      },
    });

    // Only .agent/orchestrate.md present
    await writeFile(
      path.join(sandbox.repoDir, ".agent", "orchestrate.md"),
      [
        "- Projectz URL: `https://orch.example.com/`",
        "- Projectz project ID: `proj_orch`",
        "- Projectz project key: `ORCH`",
        "- Projectz slug: `orch`",
      ].join("\n"),
      "utf8"
    );

    const fromOrchestrate = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir);
    expectThreeWayParity(fromOrchestrate);
    expect(fromOrchestrate.ts.url).toBe("https://orch.example.com");
    expect(fromOrchestrate.ts.slug).toBe("orch");
    expect(fromOrchestrate.ts.token).toBe("tok_orch_builder");
    expect(fromOrchestrate.onboard.sources.orchestratePath).toBe(
      path.join(sandbox.repoDir, ".agent", "orchestrate.md")
    );
    expect(fromOrchestrate.onboard.sources.projectJsonPath).toBeNull();

    // Add .agent/projectz.json -> overrides orchestrate.md
    await writeJson(path.join(sandbox.repoDir, ".agent", "projectz.json"), {
      url: "https://agent.example.com",
      projectId: "proj_agent",
      slug: "agent",
    });

    const fromAgentJson = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir);
    expectThreeWayParity(fromAgentJson);
    expect(fromAgentJson.ts.url).toBe("https://agent.example.com");
    expect(fromAgentJson.ts.slug).toBe("agent");
    expect(fromAgentJson.ts.token).toBe("tok_agent_builder");
    expect(fromAgentJson.onboard.sources.projectJsonPath).toBe(
      path.join(sandbox.repoDir, ".agent", "projectz.json")
    );

    // Add .projectz.json -> overrides .agent/projectz.json and orchestrate.md
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://dot.example.com",
      projectId: "proj_dot",
      slug: "dot",
    });

    const fromDotJson = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir);
    expectThreeWayParity(fromDotJson);
    expect(fromDotJson.ts.url).toBe("https://dot.example.com");
    expect(fromDotJson.ts.slug).toBe("dot");
    expect(fromDotJson.ts.token).toBe("tok_dot_builder");
    expect(fromDotJson.onboard.sources.projectJsonPath).toBe(
      path.join(sandbox.repoDir, ".projectz.json")
    );
  });

  it("stops project discovery at .git boundary across all three resolvers", async () => {
    const sandbox = await makeSandbox();

    await writeJson(path.join(sandbox.root, ".projectz.json"), {
      url: "https://parent.example.com",
      projectId: "proj_parent",
      slug: "parent",
    });
    await writeJson(path.join(sandbox.defaultConfigDir, "parent-tokens.json"), {
      baseUrl: "https://parent.example.com",
      projectId: "proj_parent",
      actors: {
        "parent-builder": { role: "builder_agent", token: "tok_parent" },
      },
    });
    // Add a second token profile so single-profile auto-discovery does not mask .git stop.
    await writeJson(path.join(sandbox.defaultConfigDir, "other-tokens.json"), {
      baseUrl: "https://other.example.com",
      projectId: "proj_other",
      actors: {
        "other-builder": { role: "builder_agent", token: "tok_other" },
      },
    });

    const snapshot = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir);
    expectThreeWayParity(snapshot);
    expect(snapshot.ts.url).toBeUndefined();
    expect(snapshot.ts.token).toBeUndefined();
    expect(snapshot.onboard.sources.projectJsonPath).toBeNull();
    expect(snapshot.onboard.sources.gitRoot).toBe(sandbox.repoDir);
  });

  it("honors PROJECTZ_CONFIG_DIR override (absolute, relative, and tilde) identically", async () => {
    const sandbox = await makeSandbox();
    const customConfigDir = path.join(sandbox.homeDir, "custom-projectz-cfg");
    await mkdir(customConfigDir, { recursive: true });

    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://override.example.com",
      projectId: "proj_override",
      slug: "custom",
    });
    await writeJson(path.join(customConfigDir, "custom-tokens.json"), {
      baseUrl: "https://override.example.com",
      projectId: "proj_override",
      actors: {
        "custom-builder": { role: "builder_agent", token: "tok_custom_dir" },
      },
    });
    // Put a decoy token file in the default ~/.config/projectz to prove override wins
    await writeJson(path.join(sandbox.defaultConfigDir, "custom-tokens.json"), {
      baseUrl: "https://override.example.com",
      projectId: "proj_override",
      actors: {
        "custom-builder": { role: "builder_agent", token: "tok_wrong_default" },
      },
    });

    const absSnapshot = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir, {
      PROJECTZ_CONFIG_DIR: customConfigDir,
    });
    expectThreeWayParity(absSnapshot);
    expect(absSnapshot.ts.configDir).toBe(customConfigDir);
    expect(absSnapshot.ts.token).toBe("tok_custom_dir");

    const tildeSnapshot = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir, {
      PROJECTZ_CONFIG_DIR: "~/custom-projectz-cfg",
    });
    expectThreeWayParity(tildeSnapshot);
    expect(tildeSnapshot.ts.configDir).toBe(customConfigDir);
    expect(tildeSnapshot.ts.token).toBe("tok_custom_dir");

    const relativeCfg = path.relative(sandbox.nestedDir, customConfigDir);
    const relSnapshot = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir, {
      PROJECTZ_CONFIG_DIR: relativeCfg,
    });
    expectThreeWayParity(relSnapshot);
    expect(relSnapshot.ts.configDir).toBe(customConfigDir);
    expect(relSnapshot.ts.token).toBe("tok_custom_dir");
  });

  it("matches slug, actor, token file, global projects[match], and origin mismatch rules", async () => {
    const sandbox = await makeSandbox();

    await writeJson(path.join(sandbox.defaultConfigDir, "alpha-tokens.json"), {
      baseUrl: "https://alpha.example.com",
      projectId: "proj_alpha",
      actors: {
        "alpha-builder": { role: "builder_agent", token: "tok_alpha_conv" },
        "alpha-alt-builder": { role: "builder_agent", token: "tok_alpha_alt" },
      },
    });
    await writeJson(path.join(sandbox.defaultConfigDir, "config.json"), {
      projects: {
        [sandbox.repoDir]: {
          url: "https://alpha.example.com",
          slug: "alpha",
          actors: {
            builder: "alpha-alt-builder",
          },
        },
      },
    });

    // Global project entry selects slug=alpha and actors.builder=alpha-alt-builder
    const fromGlobal = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir);
    expectThreeWayParity(fromGlobal);
    expect(fromGlobal.ts.slug).toBe("alpha");
    expect(fromGlobal.ts.actorId).toBe("alpha-alt-builder");
    expect(fromGlobal.onboard.builderActor).toBe("alpha-alt-builder");
    expect(fromGlobal.ts.token).toBe("tok_alpha_alt");

    // PROJECTZ_ACTOR overrides configured builder actor in worker-client and upload-screenshot.sh
    const withActorEnv = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir, {
      PROJECTZ_ACTOR: "alpha-builder",
    });
    expect(withActorEnv.ts.actorId).toBe("alpha-builder");
    expect(withActorEnv.ts.token).toBe("tok_alpha_conv");
    expect(withActorEnv.upload.token).toBe("tok_alpha_conv");
    // onboard-helper.sh is multi-role and intentionally ignores single-role PROJECTZ_ACTOR
    expect(withActorEnv.onboard.builderActor).toBe("alpha-alt-builder");
    expect(withActorEnv.onboard.hasBuilderToken).toBe(true);

    // PROJECTZ_TOKEN_FILE overrides slug/global config across all three resolvers
    const tokenFileSandbox = await makeSandbox();
    const standaloneTokenPath = path.join(tokenFileSandbox.root, "explicit-tokens.json");
    await writeJson(standaloneTokenPath, {
      baseUrl: "https://explicit.example.com",
      projectId: "proj_explicit",
      actors: {
        "exp-builder": { role: "builder_agent", token: "tok_explicit_builder" },
      },
    });
    const withTokenFile = await resolveAllThree(
      tokenFileSandbox.nestedDir,
      tokenFileSandbox.homeDir,
      { PROJECTZ_TOKEN_FILE: standaloneTokenPath }
    );
    expectThreeWayParity(withTokenFile);
    expect(withTokenFile.ts.url).toBe("https://explicit.example.com");
    expect(withTokenFile.ts.token).toBe("tok_explicit_builder");

    // Origin mismatch must withhold token across all three resolvers
    const originMismatch = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir, {
      PROJECTZ_URL: "https://other-origin.example.com",
      PROJECTZ_SLUG: "alpha",
    });
    expectThreeWayParity(originMismatch);
    expect(originMismatch.ts.url).toBe("https://other-origin.example.com");
    expect(originMismatch.ts.token).toBeUndefined();
    expect(originMismatch.onboard.hasBuilderToken).toBe(false);
    expect(originMismatch.upload.token).toBeNull();
  });

  it("rejects plaintext token in repository config across all three resolvers", async () => {
    const sandbox = await makeSandbox();
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://insecure.example.com",
      token: "should_be_rejected",
    });

    const env = buildIsolatedEnv(sandbox.homeDir);
    expect(() =>
      resolveProjectzConfig({
        env: env as Record<string, string | undefined>,
        cwd: sandbox.nestedDir,
        useHostHomeFallback: false,
      })
    ).toThrow(/Plaintext "token" is not allowed/i);

    await expect(runOnboardShowConfig(sandbox.nestedDir, env)).rejects.toThrow(
      /Plaintext "token" is not allowed/i
    );
    await expect(runUploadResolver(sandbox.nestedDir, env)).rejects.toThrow(
      /Plaintext "token" is not allowed/i
    );
  });

  it("aligns ProjectzProjectFileConfigSchema leaseTtlSeconds bounds to 30..3600", () => {
    expect(ProjectzProjectFileConfigSchema.safeParse({ leaseTtlSeconds: 30 }).success).toBe(true);
    expect(ProjectzProjectFileConfigSchema.safeParse({ leaseTtlSeconds: 29 }).success).toBe(false);
    expect(ProjectzProjectFileConfigSchema.safeParse({ leaseTtlSeconds: 3600 }).success).toBe(true);
    expect(ProjectzProjectFileConfigSchema.safeParse({ leaseTtlSeconds: 3601 }).success).toBe(
      false
    );
  });

  it("accepts triage blocks in .projectz.json and global config.json (including projects overrides)", async () => {
    const sandbox = await makeSandbox();
    await writeJson(path.join(sandbox.defaultConfigDir, "pm-tokens.json"), {
      baseUrl: "https://pm.example.com",
      projectId: "proj_pm",
      actors: {
        "pm-triage": { role: "triage_agent", token: "tok_pm_triage" },
        "pm-custom": { role: "triage_agent", token: "tok_pm_custom" },
      },
    });
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://pm.example.com",
      projectId: "proj_pm",
      slug: "pm",
      triage: {
        runtime: "claude",
        model: "claude-sonnet-4-6",
        lane: "triage",
        actor: "pm-triage",
      },
    });
    await writeJson(path.join(sandbox.defaultConfigDir, "config.json"), {
      triage: {
        skill: "projectz-pm",
      },
      projects: {
        [sandbox.repoDir]: {
          triage: {
            actor: "pm-custom",
            mcpServer: "projectz-triage",
          },
        },
      },
    });

    const env = buildIsolatedEnv(sandbox.homeDir, { PROJECTZ_ROLE: "triage" });
    const ts = resolveProjectzConfig({
      env: env as Record<string, string | undefined>,
      cwd: sandbox.nestedDir,
      useHostHomeFallback: false,
    });
    const onboard = await runOnboardShowConfig(sandbox.nestedDir, env);

    expect(ts.url).toBe("https://pm.example.com");
    expect(ts.actorId).toBe("pm-custom");
    expect(ts.token).toBe("tok_pm_custom");
    expect(ts.runtime).toBe("claude");
    expect(ts.model).toBe("claude-sonnet-4-6");
    expect(ts.lane).toBe("triage");
    expect(ts.skill).toBe("projectz-pm");
    expect(ts.mcpServer).toBe("projectz-triage");

    expect(onboard.url).toBe("https://pm.example.com");
    expect(onboard.triageActor).toBe("pm-custom");
    expect(onboard.hasTriageToken).toBe(true);
    expect(onboard.sources.matchedGlobalProjectKey).toBe(sandbox.repoDir);
  });

  it("matches triageActor precedence (actors.triage > triage.actor > top-level actor) for triage role", async () => {
    const sandbox = await makeSandbox();
    await writeJson(path.join(sandbox.defaultConfigDir, "tri-tokens.json"), {
      baseUrl: "https://tri.example.com",
      projectId: "proj_tri",
      actors: {
        "top-actor": { role: "triage_agent", token: "tok_top" },
        "pm-section-actor": { role: "triage_agent", token: "tok_pm_section" },
        "actors-map-triage": { role: "triage_agent", token: "tok_actors_map" },
      },
    });

    const resolvePmPair = async () => {
      const env = buildIsolatedEnv(sandbox.homeDir, { PROJECTZ_ROLE: "triage" });
      const ts = resolveProjectzConfig({
        env: env as Record<string, string | undefined>,
        cwd: sandbox.nestedDir,
        useHostHomeFallback: false,
      });
      const onboard = await runOnboardShowConfig(sandbox.nestedDir, env);
      return { ts, onboard };
    };

    // 1. Top-level actor fallback
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://tri.example.com",
      projectId: "proj_tri",
      slug: "tri",
      actor: "top-actor",
    });
    const fromTop = await resolvePmPair();
    expect(fromTop.ts.actorId).toBe("top-actor");
    expect(fromTop.onboard.triageActor).toBe("top-actor");
    expect(fromTop.ts.token).toBe("tok_top");
    expect(fromTop.onboard.hasTriageToken).toBe(true);

    // 2. triage.actor overrides top-level actor
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://tri.example.com",
      projectId: "proj_tri",
      slug: "tri",
      actor: "top-actor",
      triage: { actor: "pm-section-actor" },
    });
    const fromPmSection = await resolvePmPair();
    expect(fromPmSection.ts.actorId).toBe("pm-section-actor");
    expect(fromPmSection.onboard.triageActor).toBe("pm-section-actor");
    expect(fromPmSection.ts.token).toBe("tok_pm_section");
    expect(fromPmSection.onboard.hasTriageToken).toBe(true);

    // 3. actors.triage overrides triage.actor and top-level actor
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://tri.example.com",
      projectId: "proj_tri",
      slug: "tri",
      actor: "top-actor",
      triage: { actor: "pm-section-actor" },
      actors: { triage: "actors-map-triage" },
    });
    const fromActorsMap = await resolvePmPair();
    expect(fromActorsMap.ts.actorId).toBe("actors-map-triage");
    expect(fromActorsMap.onboard.triageActor).toBe("actors-map-triage");
    expect(fromActorsMap.ts.token).toBe("tok_actors_map");
    expect(fromActorsMap.onboard.hasTriageToken).toBe(true);
  });

  it("rejects plaintext triage.token in .projectz.json and .agent/projectz.json", async () => {
    for (const relPath of [".projectz.json", path.join(".agent", "projectz.json")]) {
      const sandbox = await makeSandbox();
      await writeJson(path.join(sandbox.repoDir, relPath), {
        url: "https://insecure-pm.example.com",
        triage: { token: "should_be_rejected" },
      });

      const env = buildIsolatedEnv(sandbox.homeDir, { PROJECTZ_ROLE: "triage" });
      expect(() =>
        resolveProjectzConfig({
          env: env as Record<string, string | undefined>,
          cwd: sandbox.nestedDir,
          useHostHomeFallback: false,
        })
      ).toThrow(/Plaintext "token" is not allowed/i);

      await expect(runOnboardShowConfig(sandbox.nestedDir, env)).rejects.toThrow(
        /Plaintext "token" is not allowed/i
      );
    }
  });

  it("rejects unknown keys inside triage section across worker-client and onboard-helper.sh", async () => {
    const sandbox = await makeSandbox();
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://invalid-pm.example.com",
      triage: { unknownKey: true },
    });

    const env = buildIsolatedEnv(sandbox.homeDir, { PROJECTZ_ROLE: "triage" });
    expect(() =>
      resolveProjectzConfig({
        env: env as Record<string, string | undefined>,
        cwd: sandbox.nestedDir,
        useHostHomeFallback: false,
      })
    ).toThrow(/unknownKey|unrecognized/i);

    await expect(runOnboardShowConfig(sandbox.nestedDir, env)).rejects.toThrow(
      /unrecognized key "unknownKey"/i
    );
  });

  it("maintains builder section parity and rejects builder.token and legacy worker section", async () => {
    const sandbox = await makeSandbox();
    await writeJson(path.join(sandbox.defaultConfigDir, "bld-tokens.json"), {
      baseUrl: "https://bld.example.com",
      projectId: "proj_bld",
      actors: {
        "top-builder": { role: "builder_agent", token: "tok_top_bld" },
        "section-builder": { role: "builder_agent", token: "tok_section_bld" },
      },
    });
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://bld.example.com",
      projectId: "proj_bld",
      slug: "bld",
      actor: "top-builder",
      builder: { actor: "section-builder", baseBranch: "develop" },
    });

    const resolved = await resolveAllThree(sandbox.nestedDir, sandbox.homeDir);
    expectThreeWayParity(resolved);
    expect(resolved.ts.actorId).toBe("section-builder");
    expect(resolved.onboard.builderActor).toBe("section-builder");
    expect(resolved.ts.baseBranch).toBe("develop");
    expect(resolved.ts.token).toBe("tok_section_bld");
    expect(resolved.upload.token).toBe("tok_section_bld");

    const tokenSandbox = await makeSandbox();
    await writeJson(path.join(tokenSandbox.repoDir, ".projectz.json"), {
      url: "https://insecure-bld.example.com",
      builder: { token: "should_be_rejected" },
    });
    const tokenEnv = buildIsolatedEnv(tokenSandbox.homeDir);
    expect(() =>
      resolveProjectzConfig({
        env: tokenEnv as Record<string, string | undefined>,
        cwd: tokenSandbox.nestedDir,
        useHostHomeFallback: false,
      })
    ).toThrow(/Plaintext "token" is not allowed/i);
    await expect(runOnboardShowConfig(tokenSandbox.nestedDir, tokenEnv)).rejects.toThrow(
      /Plaintext "token" is not allowed/i
    );
    await expect(runUploadResolver(tokenSandbox.nestedDir, tokenEnv)).rejects.toThrow(
      /Plaintext "token" is not allowed/i
    );

    const legacySandbox = await makeSandbox();
    await writeJson(path.join(legacySandbox.repoDir, ".projectz.json"), {
      url: "https://legacy.example.com",
      worker: { model: "legacy" },
    });
    const legacyEnv = buildIsolatedEnv(legacySandbox.homeDir);
    expect(() =>
      resolveProjectzConfig({
        env: legacyEnv as Record<string, string | undefined>,
        cwd: legacySandbox.nestedDir,
        useHostHomeFallback: false,
      })
    ).toThrow(/Unrecognized key.*"worker"/i);
    await expect(runOnboardShowConfig(legacySandbox.nestedDir, legacyEnv)).rejects.toThrow(
      /unrecognized key "worker"/i
    );
  });

  it("maintains runtime parity (top-level default, per-role overrides, env override, and grok) and rejects invalid runtimes", async () => {
    const sandbox = await makeSandbox();
    await writeJson(path.join(sandbox.repoDir, ".projectz.json"), {
      url: "https://rt.example.com",
      projectId: "proj_rt",
      harness: "grok",
      runtime: "grok",
      builder: { runtime: "codex" },
      reviewer: { runtime: "claude" },
      triage: { runtime: "agy" },
    });

    const resolveRole = (role: "builder" | "reviewer" | "triage", extraEnv: Record<string, string> = {}) => {
      const env = buildIsolatedEnv(sandbox.homeDir, { PROJECTZ_ROLE: role, ...extraEnv });
      return resolveProjectzConfig({
        env: env as Record<string, string | undefined>,
        cwd: sandbox.nestedDir,
        useHostHomeFallback: false,
      });
    };

    const baseEnv = buildIsolatedEnv(sandbox.homeDir);
    const onboard = await runOnboardShowConfig(sandbox.nestedDir, baseEnv);

    expect(onboard.harness).toBe("grok");
    expect(onboard.runtime).toBe("grok");
    expect(onboard.builderRuntime).toBe("codex");
    expect(onboard.reviewerRuntime).toBe("claude");
    expect(onboard.triageRuntime).toBe("agy");

    expect(resolveRole("builder").runtime).toBe(onboard.builderRuntime);
    expect(resolveRole("reviewer").runtime).toBe(onboard.reviewerRuntime);
    expect(resolveRole("triage").runtime).toBe(onboard.triageRuntime);

    // PROJECTZ_RUNTIME overrides top-level and per-role runtimes
    const envOverride = buildIsolatedEnv(sandbox.homeDir, { PROJECTZ_RUNTIME: "grok" });
    const onboardOverride = await runOnboardShowConfig(sandbox.nestedDir, envOverride);
    expect(onboardOverride.runtime).toBe("grok");
    expect(onboardOverride.builderRuntime).toBe("grok");
    expect(onboardOverride.reviewerRuntime).toBe("grok");
    expect(onboardOverride.triageRuntime).toBe("grok");
    expect(resolveRole("builder", { PROJECTZ_RUNTIME: "grok" }).runtime).toBe("grok");
    expect(resolveRole("reviewer", { PROJECTZ_RUNTIME: "grok" }).runtime).toBe("grok");
    expect(resolveRole("triage", { PROJECTZ_RUNTIME: "grok" }).runtime).toBe("grok");

    // Global per-project default runtime fallback when roles omit override
    const defaultOnlySandbox = await makeSandbox();
    await writeJson(path.join(defaultOnlySandbox.repoDir, ".projectz.json"), {
      url: "https://rt-def.example.com",
      runtime: "grok",
    });
    const defEnv = buildIsolatedEnv(defaultOnlySandbox.homeDir);
    const defOnboard = await runOnboardShowConfig(defaultOnlySandbox.nestedDir, defEnv);
    expect(defOnboard.runtime).toBe("grok");
    expect(defOnboard.builderRuntime).toBe("grok");
    expect(defOnboard.reviewerRuntime).toBe("grok");
    expect(defOnboard.triageRuntime).toBe("grok");

    // Invalid top-level runtime rejected by both resolvers
    const badTopSandbox = await makeSandbox();
    await writeJson(path.join(badTopSandbox.repoDir, ".projectz.json"), {
      url: "https://bad-rt.example.com",
      runtime: "bogus",
    });
    const badTopEnv = buildIsolatedEnv(badTopSandbox.homeDir);
    expect(() =>
      resolveProjectzConfig({
        env: badTopEnv as Record<string, string | undefined>,
        cwd: badTopSandbox.nestedDir,
        useHostHomeFallback: false,
      })
    ).toThrow(/bogus|runtime/i);
    await expect(runOnboardShowConfig(badTopSandbox.nestedDir, badTopEnv)).rejects.toThrow(
      /invalid .*runtime/i
    );

    // Invalid daemon-section runtime rejected by both resolvers
    for (const section of ["builder", "reviewer", "triage"] as const) {
      const badSecSandbox = await makeSandbox();
      await writeJson(path.join(badSecSandbox.repoDir, ".projectz.json"), {
        url: "https://bad-sec-rt.example.com",
        [section]: { runtime: "nope" },
      });
      const badSecEnv = buildIsolatedEnv(badSecSandbox.homeDir, { PROJECTZ_ROLE: section });
      expect(() =>
        resolveProjectzConfig({
          env: badSecEnv as Record<string, string | undefined>,
          cwd: badSecSandbox.nestedDir,
          useHostHomeFallback: false,
        })
      ).toThrow(/nope|runtime/i);
      await expect(runOnboardShowConfig(badSecSandbox.nestedDir, badSecEnv)).rejects.toThrow(
        /invalid .*runtime/i
      );
    }

    // Invalid PROJECTZ_RUNTIME env var rejected by both resolvers
    const badEnv = buildIsolatedEnv(defaultOnlySandbox.homeDir, { PROJECTZ_RUNTIME: "not-real" });
    await expect(runOnboardShowConfig(defaultOnlySandbox.nestedDir, badEnv)).rejects.toThrow(
      /invalid PROJECTZ_RUNTIME/i
    );
  });
});
