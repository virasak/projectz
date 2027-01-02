import { execFile } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { build } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  findProjectFiles,
  formatInspectedWorkerConfig,
  inspectWorkerConfig,
  loadExplicitGlobalFileConfig,
  parseOrchestrateMarkdown,
  parseWorkerCliArgs,
  parseWorkerConfigArgs,
  resolveProjectzConfig,
  type WorkerClientConfig,
} from "../src/index";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const ONBOARD_HELPER_PATH = path.join(REPO_ROOT, "skills/projectz-onboard/onboard-helper.sh");
const UPLOAD_SCRIPT_PATH = path.join(
  REPO_ROOT,
  "skills/projectz-upload-screenshot/upload-screenshot.sh"
);

const MINIMAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

const ShowConfigJsonSchema = z.object({
  url: z.string().nullable(),
  projectId: z.string().nullable(),
  projectKey: z.string().nullable(),
  repoId: z.string().nullable(),
  slug: z.string().nullable(),
  tokenFile: z.string().nullable(),
  hasTriageToken: z.boolean(),
  hasBuilderToken: z.boolean(),
  hasReviewerToken: z.boolean(),
  baseBranch: z.string().nullable(),
  harness: z.string().nullable(),
  serverPrefix: z.string().nullable(),
  roles: z.array(z.string()).nullable(),
  triageActor: z.string().nullable(),
  builderActor: z.string().nullable(),
  reviewerActor: z.string().nullable(),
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

interface UploadMockServerHandle {
  baseUrl: string;
  uploads: Array<{
    method: string;
    url: string;
    authorization: string | undefined;
    body: string;
  }>;
  close: () => Promise<void>;
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startUploadMockServer(): Promise<UploadMockServerHandle> {
  const uploads: UploadMockServerHandle["uploads"] = [];
  const server = http.createServer(async (req, res) => {
    const reqUrl = req.url ?? "/";
    const method = req.method ?? "GET";
    const body = await readRequestBody(req);
    if (method === "POST" && /^\/api\/v1\/work-items\/[^/]+\/media$/.test(reqUrl)) {
      uploads.push({
        method,
        url: reqUrl,
        authorization: req.headers.authorization,
        body,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ media: { url: "https://cdn.example/shot.png" } }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected upload mock server address");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    uploads,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function buildCleanProcessEnv(
  overrides: Record<string, string | undefined>
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("PROJECTZ_") && key !== "PM_ADMIN_TOKEN") {
      clean[key] = value;
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete clean[key];
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

function parseConfigOrThrow(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  cwd: string
): WorkerClientConfig {
  const res = parseWorkerCliArgs(argv, env, { cwd });
  if (res.help) {
    throw new Error("Unexpected help response from parseWorkerCliArgs");
  }
  return res.config;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

function makeTokensFixture(options: {
  baseUrl?: string;
  projectId?: string;
  repoId?: string;
  slugPrefix?: string;
  triageToken?: string;
  builderToken?: string;
  reviewerToken?: string;
  extraActors?: Record<string, { role?: string; token?: string }>;
}): Record<string, unknown> {
  const prefix = options.slugPrefix ?? "demo";
  const actors: Record<string, unknown> = {};
  if (options.triageToken !== undefined) {
    actors[`${prefix}-triage`] = {
      id: `${prefix}-triage`,
      role: "triage_agent",
      token: options.triageToken,
    };
  }
  if (options.builderToken !== undefined) {
    actors[`${prefix}-builder`] = {
      id: `${prefix}-builder`,
      role: "builder_agent",
      token: options.builderToken,
    };
  }
  if (options.reviewerToken !== undefined) {
    actors[`${prefix}-reviewer`] = {
      id: `${prefix}-reviewer`,
      role: "reviewer_agent",
      token: options.reviewerToken,
    };
  }
  if (options.extraActors) {
    for (const [id, entry] of Object.entries(options.extraActors)) {
      actors[id] = { id, ...entry };
    }
  }

  return {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
    ...(options.repoId !== undefined ? { repoId: options.repoId } : {}),
    actors,
  };
}

describe("project + global config resolution", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const cleanup = cleanups.pop();
      if (cleanup) {
        await cleanup();
      }
    }
  });

  async function createSandbox(): Promise<{
    root: string;
    homeDir: string;
    configDir: string;
    repoDir: string;
  }> {
    const root = await mkdtemp(path.join(os.tmpdir(), "projectz-cfg-res-"));
    cleanups.push(async () => {
      await rm(root, { recursive: true, force: true });
    });
    const homeDir = path.join(root, "home");
    const configDir = path.join(homeDir, ".config", "projectz");
    const repoDir = path.join(root, "repo");
    await mkdir(homeDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    return { root, homeDir, configDir, repoDir };
  }

  describe("1. Project discovery & .git boundary", () => {
    it("walks upward from root, nested subdirectory, and git worktree to set repoDir", async () => {
      const { root, homeDir, repoDir } = await createSandbox();
      await mkdir(path.join(repoDir, ".git"), { recursive: true });
      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://pm.example.com",
        projectId: "proj_root",
      });

      const nestedDir = path.join(repoDir, "packages/app/src");
      await mkdir(nestedDir, { recursive: true });

      const fromRoot = parseConfigOrThrow([], { HOME: homeDir }, repoDir);
      const fromNested = parseConfigOrThrow([], { HOME: homeDir }, nestedDir);
      expect(fromRoot.repoDir).toBe(repoDir);
      expect(fromNested.repoDir).toBe(repoDir);
      expect(fromNested.url).toBe("https://pm.example.com");
      expect(fromNested.project).toBe("proj_root");

      const wtDir = path.join(root, "wt-branch");
      const wtNested = path.join(wtDir, "packages/app/src");
      await mkdir(wtNested, { recursive: true });
      await writeText(
        path.join(wtDir, ".git"),
        `gitdir: ${path.join(repoDir, ".git/worktrees/wt-branch")}\n`
      );
      await writeJson(path.join(wtDir, ".agent/projectz.json"), {
        url: "https://wt.example.com",
        projectId: "proj_wt",
      });

      const fromWt = parseConfigOrThrow([], { HOME: homeDir }, wtNested);
      expect(fromWt.repoDir).toBe(wtDir);
      expect(fromWt.url).toBe("https://wt.example.com");
      expect(fromWt.project).toBe("proj_wt");
    });

    it("stops at .git directory and .git file boundaries without reading parent configs", async () => {
      const { root, homeDir } = await createSandbox();
      await writeJson(path.join(root, ".projectz.json"), {
        url: "https://parent-leak.example.com",
        projectId: "proj_parent",
      });

      const repoWithGitDir = path.join(root, "child-git-dir");
      const childSub = path.join(repoWithGitDir, "packages/app/src");
      await mkdir(path.join(repoWithGitDir, ".git"), { recursive: true });
      await mkdir(childSub, { recursive: true });

      expect(findProjectFiles(childSub)).toEqual({ gitRoot: repoWithGitDir });
      expect(() => parseConfigOrThrow([], { HOME: homeDir }, childSub)).toThrow(
        /Invalid worker client configuration/
      );

      const repoWithGitFile = path.join(root, "child-git-file");
      const childWtSub = path.join(repoWithGitFile, "packages/app/src");
      await mkdir(childWtSub, { recursive: true });
      await writeText(path.join(repoWithGitFile, ".git"), "gitdir: /tmp/external-git-dir\n");

      expect(findProjectFiles(childWtSub)).toEqual({ gitRoot: repoWithGitFile });
      expect(() => parseConfigOrThrow([], { HOME: homeDir }, childWtSub)).toThrow(
        /Invalid worker client configuration/
      );
    });

    it("prefers .projectz.json over .agent/projectz.json and merges .agent/projectz.json with .agent/orchestrate.md", async () => {
      const { homeDir, repoDir, root } = await createSandbox();
      await mkdir(path.join(repoDir, ".git"), { recursive: true });
      await writeText(
        path.join(repoDir, ".agent/orchestrate.md"),
        [
          "- Projectz URL: `https://orch.example.com`",
          "- Projectz project ID: `proj_orch`",
          "- Default branch: `main`",
        ].join("\n")
      );
      await writeJson(path.join(repoDir, ".agent/projectz.json"), {
        url: "https://agent.example.com",
        projectId: "proj_agent",
        model: "claude-sonnet",
      });
      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://dot.example.com",
        projectId: "proj_dot",
        model: "gpt-5",
      });

      const dotWinner = parseConfigOrThrow([], { HOME: homeDir }, repoDir);
      expect(dotWinner.url).toBe("https://dot.example.com");
      expect(dotWinner.project).toBe("proj_dot");
      expect(dotWinner.model).toBe("gpt-5");
      expect(dotWinner.baseBranch).toBe("main");

      const mergeRepo = path.join(root, "merge-repo");
      const mergeSub = path.join(mergeRepo, "src");
      await mkdir(path.join(mergeRepo, ".git"), { recursive: true });
      await mkdir(mergeSub, { recursive: true });
      await writeText(
        path.join(mergeRepo, ".agent/orchestrate.md"),
        [
          "- Projectz URL: `https://orch-only.example.com`",
          "- Projectz project ID: `proj_merged`",
          "- Projectz project key: `MRG`",
          "- Default branch: `develop`",
        ].join("\n")
      );
      await writeJson(path.join(mergeRepo, ".agent/projectz.json"), {
        baseBranch: "release/v2",
        maxConcurrency: 3,
      });

      const merged = parseConfigOrThrow([], { HOME: homeDir }, mergeSub);
      expect(merged.repoDir).toBe(mergeRepo);
      expect(merged.url).toBe("https://orch-only.example.com");
      expect(merged.project).toBe("proj_merged");
      expect(merged.baseBranch).toBe("release/v2");
      expect(merged.maxConcurrency).toBe(3);
    });
  });

  describe("2. .agent/orchestrate.md parsing", () => {
    it("extracts URL, project ID, project key, default branch, optional slug, and role MCP servers -> serverPrefix", async () => {
      const { homeDir, repoDir } = await createSandbox();
      await mkdir(path.join(repoDir, ".git"), { recursive: true });
      await writeText(
        path.join(repoDir, ".agent/orchestrate.md"),
        [
          "# Repo rules",
          "- Projectz URL: `https://pm.acme.dev/`",
          "- Projectz project key: `ACME`",
          "- Projectz project ID: `01ABC123`",
          "- Projectz slug: `acme-app`",
          "- Default branch: `trunk`",
          "  - `acme-triage` (`triage_agent` role) -> triage",
          "  - `acme-builder` (`builder_agent` role) -> builder",
          "  - `acme-reviewer` (`reviewer_agent` role) -> reviewer",
        ].join("\n")
      );

      const resolved = resolveProjectzConfig({
        env: { HOME: homeDir },
        cwd: repoDir,
        useHostHomeFallback: false,
      });
      expect(resolved.url).toBe("https://pm.acme.dev");
      expect(resolved.projectId).toBe("01ABC123");
      expect(resolved.projectKey).toBe("ACME");
      expect(resolved.slug).toBe("acme-app");
      expect(resolved.baseBranch).toBe("trunk");
      expect(resolved.serverPrefix).toBe("acme");
      expect(resolved.mcpServers).toEqual({
        triage: "acme-triage",
        builder: "acme-builder",
        reviewer: "acme-reviewer",
      });

      const builderCfg = parseConfigOrThrow(["--role", "builder"], { HOME: homeDir }, repoDir);
      expect(builderCfg.mcpServer).toBe("acme-builder");
      expect(builderCfg.baseBranch).toBe("trunk");

      const reviewerCfg = parseConfigOrThrow(["--role", "reviewer"], { HOME: homeDir }, repoDir);
      expect(reviewerCfg.mcpServer).toBe("acme-reviewer");
    });

    it("ignores template <placeholder> values and fenced code block lines", async () => {
      const { readFile } = await import("node:fs/promises");
      const templateContent = await readFile(
        path.join(REPO_ROOT, "templates/orchestrate.md"),
        "utf8"
      );
      expect(parseOrchestrateMarkdown(templateContent)).toEqual({});

      const fenced = [
        "```sh",
        "- Projectz URL: https://fenced.example.com",
        "- Projectz project ID: FENCED_ID",
        "- Projectz project key: FENCED_KEY",
        "- Projectz slug: fenced-slug",
        "- Default branch: fenced-branch",
        "- `fenced-builder` (`builder_agent` role)",
        "```",
        "",
        "- Projectz URL: `https://real.example.com`",
        "- Projectz project ID: `<PLACEHOLDER_ID>`",
        "- Projectz project key: `REAL`",
        "- Default branch: `<main>`",
      ].join("\n");

      expect(parseOrchestrateMarkdown(fenced)).toEqual({
        url: "https://real.example.com",
        projectKey: "REAL",
      });
    });
  });

  describe("3. Global config.json, role blocks, and projects overrides", () => {
    it("applies top-level defaults and builder vs reviewer blocks via --role and PROJECTZ_DEFAULT_ROLE", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      await writeJson(path.join(configDir, "config.json"), {
        url: "https://global.example.com",
        projectId: "proj_global",
        runtime: "claude",
        model: "default-model",
        baseBranch: "main",
        builder: {
          model: "builder-model",
          maxConcurrency: 3,
          mcpServer: "custom-builder",
        },
        reviewer: {
          model: "reviewer-model",
          reviewFocus: "security",
          isAdvisory: true,
          baseBranch: "develop",
          mcpServer: "custom-reviewer",
        },
      });

      const builder = parseConfigOrThrow(["--role", "builder"], { HOME: homeDir }, repoDir);
      expect(builder.role).toBe("builder");
      expect(builder.runtime).toBe("claude");
      expect(builder.model).toBe("builder-model");
      expect(builder.maxConcurrency).toBe(3);
      expect(builder.mcpServer).toBe("custom-builder");
      expect(builder.baseBranch).toBe("main");

      const reviewerByFlag = parseConfigOrThrow(["--role", "reviewer"], { HOME: homeDir }, repoDir);
      expect(reviewerByFlag.role).toBe("reviewer");
      expect(reviewerByFlag.model).toBe("reviewer-model");
      expect(reviewerByFlag.reviewFocus).toBe("security");
      expect(reviewerByFlag.isAdvisory).toBe(true);
      expect(reviewerByFlag.baseBranch).toBe("develop");
      expect(reviewerByFlag.mcpServer).toBe("custom-reviewer");

      const reviewerByEnv = parseConfigOrThrow(
        [],
        { HOME: homeDir, PROJECTZ_DEFAULT_ROLE: "reviewer" },
        repoDir
      );
      expect(reviewerByEnv.role).toBe("reviewer");
      expect(reviewerByEnv.model).toBe("reviewer-model");
      expect(reviewerByEnv.reviewFocus).toBe("security");
    });

    it("matches projects[...] overrides by ~/ repo path, symlink/realpath, projectId, projectKey, project, and slug", async () => {
      const { root, homeDir, configDir } = await createSandbox();
      const homeRepo = path.join(homeDir, "workspace", "tilde-app");
      const realTargetRepo = path.join(root, "real-target-repo");
      const symlinkRepo = path.join(root, "symlink-repo");
      await mkdir(homeRepo, { recursive: true });
      await mkdir(realTargetRepo, { recursive: true });
      await symlink(realTargetRepo, symlinkRepo);

      const idRepo = path.join(root, "id-repo");
      const keyRepo = path.join(root, "key-repo");
      const projRepo = path.join(root, "proj-repo");
      const slugRepo = path.join(root, "slug-repo");

      await writeJson(path.join(idRepo, ".projectz.json"), {
        url: "https://id.example.com",
        projectId: "proj_by_id",
      });
      await writeJson(path.join(keyRepo, ".projectz.json"), {
        url: "https://key.example.com",
        projectKey: "BYKEY",
      });
      await writeJson(path.join(projRepo, ".projectz.json"), {
        url: "https://proj.example.com",
        project: "PROJ_ATTR",
      });
      await writeJson(path.join(slugRepo, ".projectz.json"), {
        url: "https://slug.example.com",
        projectId: "proj_s1",
        slug: "slug-match",
      });

      await writeJson(path.join(configDir, "config.json"), {
        projects: {
          "~/workspace/tilde-app": {
            url: "https://tilde.example.com",
            projectId: "proj_tilde",
            model: "tilde-model",
          },
          [await realpath(realTargetRepo)]: {
            url: "https://symlink.example.com",
            projectId: "proj_symlink",
            model: "symlink-model",
          },
          proj_by_id: {
            model: "id-model",
          },
          by_key_entry: {
            projectKey: "BYKEY",
            model: "key-model",
          },
          by_project_entry: {
            project: "PROJ_ATTR",
            model: "project-model",
          },
          by_slug_entry: {
            slug: "slug-match",
            model: "slug-model",
          },
        },
      });

      expect(parseConfigOrThrow([], { HOME: homeDir }, homeRepo).model).toBe("tilde-model");
      expect(parseConfigOrThrow([], { HOME: homeDir }, symlinkRepo).model).toBe("symlink-model");
      expect(parseConfigOrThrow([], { HOME: homeDir }, idRepo).model).toBe("id-model");
      expect(parseConfigOrThrow([], { HOME: homeDir }, keyRepo).model).toBe("key-model");
      expect(parseConfigOrThrow([], { HOME: homeDir }, projRepo).model).toBe("project-model");
      expect(parseConfigOrThrow([], { HOME: homeDir }, slugRepo).model).toBe("slug-model");
    });
  });

  describe("4. Full precedence chain & agentArgs semantics", () => {
    it("enforces CLI > env > explicit slug/tokenFile > global projects[match] > project JSON > orchestrate.md > global defaults > auto tokens > built-in defaults", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      await mkdir(path.join(repoDir, ".git"), { recursive: true });

      const autoTokenFile = path.join(configDir, "auto-app-tokens.json");
      const explicitEnvTokenFile = path.join(configDir, "env-explicit-tokens.json");
      const explicitCliTokenFile = path.join(configDir, "cli-explicit-tokens.json");

      await writeJson(
        autoTokenFile,
        makeTokensFixture({
          baseUrl: "https://auto.example.com",
          projectId: "proj_auto",
          slugPrefix: "auto-app",
          builderToken: "tok_auto_builder",
        })
      );
      await writeJson(
        explicitEnvTokenFile,
        makeTokensFixture({
          baseUrl: "https://env-tok.example.com",
          projectId: "proj_env_tok",
          slugPrefix: "env-explicit",
          builderToken: "tok_env_explicit",
        })
      );
      await writeJson(
        explicitCliTokenFile,
        makeTokensFixture({
          baseUrl: "https://cli-tok.example.com",
          projectId: "proj_cli_tok",
          slugPrefix: "cli-explicit",
          builderToken: "tok_cli_explicit",
        })
      );

      await writeJson(path.join(configDir, "config.json"), {
        url: "https://global-default.example.com",
        projectId: "proj_global_default",
        baseBranch: "global-branch",
        model: "global-model",
        effort: "low",
        agentArgs: ["--global-arg"],
        projects: {
          [repoDir]: {
            url: "https://global-proj.example.com",
            projectId: "proj_global_match",
            baseBranch: "global-proj-branch",
            agentArgs: ["--global-proj-arg"],
          },
        },
      });

      await writeText(
        path.join(repoDir, ".agent/orchestrate.md"),
        [
          "- Projectz URL: `https://orch.example.com`",
          "- Projectz project ID: `proj_orch`",
          "- Default branch: `orch-branch`",
        ].join("\n")
      );
      await writeJson(path.join(repoDir, ".agent/projectz.json"), {
        url: "https://proj-json.example.com",
        projectId: "proj_json",
        baseBranch: "proj-json-branch",
        model: "proj-json-model",
        agentArgs: ["--proj-json-arg"],
      });

      // Global project override beats project JSON, orchestrate.md, and global defaults
      const fromLayers = parseConfigOrThrow([], { HOME: homeDir }, repoDir);
      expect(fromLayers.url).toBe("https://global-proj.example.com");
      expect(fromLayers.project).toBe("proj_global_match");
      expect(fromLayers.baseBranch).toBe("global-proj-branch");
      expect(fromLayers.model).toBe("proj-json-model");
      expect(fromLayers.effort).toBe("low");
      expect(fromLayers.runtime).toBe("agy"); // built-in default

      // Explicit env --token-file beats global project for url/project/token
      const fromEnvTokenFile = parseConfigOrThrow(
        [],
        { HOME: homeDir, PROJECTZ_TOKEN_FILE: explicitEnvTokenFile },
        repoDir
      );
      expect(fromEnvTokenFile.url).toBe("https://env-tok.example.com");
      expect(fromEnvTokenFile.project).toBe("proj_env_tok");
      expect(fromEnvTokenFile.token).toBe("tok_env_explicit");

      // Explicit CLI --slug beats env token-file, and env vars beat explicit slug/tokenFile
      const fromCliSlugAndEnv = parseConfigOrThrow(
        ["--slug", "cli-explicit"],
        {
          HOME: homeDir,
          PROJECTZ_TOKEN_FILE: explicitEnvTokenFile,
          PROJECTZ_URL: "https://env-var.example.com",
          PROJECTZ_PROJECT: "proj_env_var",
          PROJECTZ_MODEL: "env-model",
        },
        repoDir
      );
      expect(fromCliSlugAndEnv.url).toBe("https://env-var.example.com");
      expect(fromCliSlugAndEnv.project).toBe("proj_env_var");
      expect(fromCliSlugAndEnv.model).toBe("env-model");

      // CLI flags beat env vars
      const fromCliFlags = parseConfigOrThrow(
        [
          "--url",
          "https://cli-flag.example.com",
          "--project",
          "proj_cli_flag",
          "--token",
          "tok_cli_flag",
          "--model",
          "cli-model",
          "--base-branch",
          "cli-branch",
          "--agent-arg",
          "--cli-1",
          "--agent-arg",
          "--cli-2",
        ],
        {
          HOME: homeDir,
          PROJECTZ_URL: "https://env-var.example.com",
          PROJECTZ_PROJECT: "proj_env_var",
          PROJECTZ_TOKEN: "tok_env_var",
          PROJECTZ_MODEL: "env-model",
        },
        repoDir
      );
      expect(fromCliFlags.url).toBe("https://cli-flag.example.com");
      expect(fromCliFlags.project).toBe("proj_cli_flag");
      expect(fromCliFlags.token).toBe("tok_cli_flag");
      expect(fromCliFlags.model).toBe("cli-model");
      expect(fromCliFlags.baseBranch).toBe("cli-branch");
      // Higher config layer replaces lower config layer; CLI --agent-arg appends
      expect(fromCliFlags.agentArgs).toEqual(["--global-proj-arg", "--cli-1", "--cli-2"]);
    });

    it("replaces lower config agentArgs with higher layer and falls back when higher layer omits agentArgs", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      await writeJson(path.join(configDir, "config.json"), {
        url: "https://example.com",
        projectId: "proj_1",
        agentArgs: ["--g-base"],
        builder: {
          agentArgs: ["--g-worker"],
        },
      });
      await writeJson(path.join(repoDir, ".projectz.json"), {
        agentArgs: ["--repo-base"],
      });

      const repoLayer = parseConfigOrThrow(["--agent-arg", "--extra"], { HOME: homeDir }, repoDir);
      expect(repoLayer.agentArgs).toEqual(["--repo-base", "--extra"]);

      await writeJson(path.join(repoDir, ".projectz.json"), {
        agentArgs: ["--repo-base"],
        builder: {
          agentArgs: ["--repo-worker"],
        },
      });
      const repoWorkerLayer = parseConfigOrThrow(
        ["--agent-arg", "--extra"],
        { HOME: homeDir },
        repoDir
      );
      expect(repoWorkerLayer.agentArgs).toEqual(["--repo-worker", "--extra"]);
    });
  });

  describe("5. *-tokens.json matching & security", () => {
    it("matches token files via Pass 1 (projectId), Pass 2 (baseUrl shared token), and Pass 3 (single-file fallback)", async () => {
      const { homeDir, configDir, root } = await createSandbox();

      // Pass 3: single-file fallback with no url or projectId in repo/CLI
      const emptyRepo = path.join(root, "empty-repo");
      await mkdir(emptyRepo, { recursive: true });
      await writeJson(
        path.join(configDir, "solo-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://solo.example.com",
          projectId: "proj_solo",
          slugPrefix: "solo",
          builderToken: "tok_solo_builder",
        })
      );
      const pass3 = parseConfigOrThrow([], { HOME: homeDir }, emptyRepo);
      expect(pass3.url).toBe("https://solo.example.com");
      expect(pass3.project).toBe("proj_solo");
      expect(pass3.token).toBe("tok_solo_builder");

      // Pass 1: multiple token files on same baseUrl, distinct projectIds
      await writeJson(
        path.join(configDir, "alpha-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://shared.example.com",
          projectId: "proj_alpha",
          slugPrefix: "alpha",
          builderToken: "tok_alpha_builder",
        })
      );
      await writeJson(
        path.join(configDir, "beta-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://shared.example.com",
          projectId: "proj_beta",
          slugPrefix: "beta",
          builderToken: "tok_beta_builder",
        })
      );

      const pass1Repo = path.join(root, "pass1-repo");
      await writeJson(path.join(pass1Repo, ".projectz.json"), {
        url: "https://shared.example.com",
        projectId: "proj_beta",
      });
      const pass1 = parseConfigOrThrow([], { HOME: homeDir }, pass1Repo);
      expect(pass1.token).toBe("tok_beta_builder");
      expect(pass1.project).toBe("proj_beta");

      // Pass 2: shared machine token file authenticates a second project on same control plane
      const secondControlPlaneUrl = "https://machine.example.com";
      await writeJson(
        path.join(configDir, "machine-tokens.json"),
        makeTokensFixture({
          baseUrl: secondControlPlaneUrl,
          projectId: "proj_first_on_machine",
          slugPrefix: "machine",
          builderToken: "tok_machine_builder",
        })
      );
      const secondProjRepo = path.join(root, "second-proj-repo");
      await writeJson(path.join(secondProjRepo, ".projectz.json"), {
        url: secondControlPlaneUrl,
        projectId: "proj_second_on_machine",
      });
      const pass2 = parseConfigOrThrow([], { HOME: homeDir }, secondProjRepo);
      expect(pass2.url).toBe(secondControlPlaneUrl);
      expect(pass2.project).toBe("proj_second_on_machine");
      expect(pass2.token).toBe("tok_machine_builder");
    });

    it("throws clear ambiguity errors when >1 token file matches projectId or baseUrl", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      await writeJson(
        path.join(configDir, "dup-a-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://dup.example.com",
          projectId: "proj_dup",
          slugPrefix: "dup-a",
          builderToken: "tok_a",
        })
      );
      await writeJson(
        path.join(configDir, "dup-b-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://dup.example.com",
          projectId: "proj_dup",
          slugPrefix: "dup-b",
          builderToken: "tok_b",
        })
      );

      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://dup.example.com",
        projectId: "proj_dup",
      });
      expect(() => parseConfigOrThrow([], { HOME: homeDir }, repoDir)).toThrow(
        /Multiple token files .* match projectId 'proj_dup'/
      );

      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://dup.example.com",
        projectId: "proj_other",
      });
      expect(() => parseConfigOrThrow([], { HOME: homeDir }, repoDir)).toThrow(
        /Multiple token files .* match URL 'https:\/\/dup\.example\.com'/
      );
    });

    it("never attaches tokens from *-tokens.json or global config.json when resolved url differs from token origin", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      await writeJson(
        path.join(configDir, "origin-a-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://origin-a.example.com",
          projectId: "proj_a",
          slugPrefix: "origin-a",
          builderToken: "tok_origin_a",
        })
      );
      await writeJson(path.join(configDir, "config.json"), {
        url: "https://origin-a.example.com",
        token: "tok_global_origin_a",
        projects: {
          [repoDir]: {
            url: "https://origin-a.example.com",
            token: "tok_project_origin_a",
            slug: "origin-a",
          },
        },
      });

      const mismatched = parseConfigOrThrow(
        ["--url", "https://origin-b.example.com", "--project", "proj_b"],
        { HOME: homeDir },
        repoDir
      );
      expect(mismatched.url).toBe("https://origin-b.example.com");
      expect(mismatched.token).toBeUndefined();

      const explicitSlugMismatch = parseConfigOrThrow(
        ["--slug", "origin-a", "--url", "https://origin-b.example.com", "--project", "proj_b"],
        { HOME: homeDir },
        repoDir
      );
      expect(explicitSlugMismatch.token).toBeUndefined();
    });

    it("skips auto-attached tokens when devActorId is set while honoring explicit --slug, --token-file, and --token", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      await writeJson(
        path.join(configDir, "dev-app-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://dev.example.com",
          projectId: "proj_dev",
          slugPrefix: "dev-app",
          builderToken: "tok_auto_should_skip",
        })
      );
      await writeJson(path.join(configDir, "config.json"), {
        token: "tok_global_should_skip",
      });
      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://dev.example.com",
        projectId: "proj_dev",
        slug: "dev-app",
      });

      const cliDev = parseConfigOrThrow(
        ["--dev-actor-id", "dev-human"],
        { HOME: homeDir },
        repoDir
      );
      expect(cliDev.devActorId).toBe("dev-human");
      expect(cliDev.token).toBeUndefined();

      const envDev = parseConfigOrThrow(
        [],
        { HOME: homeDir, PROJECTZ_DEV_ACTOR_ID: "dev-env" },
        repoDir
      );
      expect(envDev.devActorId).toBe("dev-env");
      expect(envDev.token).toBeUndefined();

      const explicitSlugWithDev = parseConfigOrThrow(
        ["--dev-actor-id", "dev-human", "--slug", "dev-app"],
        { HOME: homeDir },
        repoDir
      );
      expect(explicitSlugWithDev.token).toBe("tok_auto_should_skip");

      const explicitFileWithDev = parseConfigOrThrow(
        [
          "--dev-actor-id",
          "dev-human",
          "--token-file",
          path.join(configDir, "dev-app-tokens.json"),
        ],
        { HOME: homeDir },
        repoDir
      );
      expect(explicitFileWithDev.token).toBe("tok_auto_should_skip");

      const explicitTokenWithDev = parseConfigOrThrow(
        ["--dev-actor-id", "dev-human", "--token", "tok_explicit"],
        { HOME: homeDir },
        repoDir
      );
      expect(explicitTokenWithDev.token).toBe("tok_explicit");
    });

    it("enforces strict role separation between builder_agent and reviewer_agent without cross-role fallback", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      await writeJson(
        path.join(configDir, "builder-only-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://roles.example.com",
          projectId: "proj_roles",
          slugPrefix: "builder-only",
          builderToken: "tok_builder_only",
        })
      );
      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://roles.example.com",
        projectId: "proj_roles",
        slug: "builder-only",
      });

      const builderCfg = parseConfigOrThrow(["--role", "builder"], { HOME: homeDir }, repoDir);
      expect(builderCfg.token).toBe("tok_builder_only");

      expect(() => parseConfigOrThrow(["--role", "reviewer"], { HOME: homeDir }, repoDir)).toThrow(
        /does not contain a valid reviewer_agent token/
      );

      await writeJson(
        path.join(configDir, "reviewer-only-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://roles.example.com",
          projectId: "proj_roles",
          slugPrefix: "reviewer-only",
          reviewerToken: "tok_reviewer_only",
        })
      );
      const reviewerCfg = parseConfigOrThrow(
        ["--role", "reviewer", "--slug", "reviewer-only"],
        { HOME: homeDir },
        repoDir
      );
      expect(reviewerCfg.token).toBe("tok_reviewer_only");

      expect(() =>
        parseConfigOrThrow(
          ["--role", "builder", "--slug", "reviewer-only"],
          { HOME: homeDir },
          repoDir
        )
      ).toThrow(/does not contain a valid builder_agent token/);
    });

    it("rejects plaintext token in .projectz.json and .agent/projectz.json (top-level, builder, and reviewer)", async () => {
      const { homeDir, root } = await createSandbox();

      const cases: Array<{ relPath: string; body: Record<string, unknown> }> = [
        {
          relPath: ".projectz.json",
          body: { url: "https://a.example.com", projectId: "p1", token: "secret" },
        },
        {
          relPath: ".projectz.json",
          body: { url: "https://a.example.com", projectId: "p1", builder: { token: "secret" } },
        },
        {
          relPath: ".agent/projectz.json",
          body: { url: "https://a.example.com", projectId: "p1", reviewer: { token: "secret" } },
        },
      ];

      for (const [idx, testCase] of cases.entries()) {
        const dir = path.join(root, `plaintext-${idx}`);
        await writeJson(path.join(dir, testCase.relPath), testCase.body);
        expect(() => parseConfigOrThrow([], { HOME: homeDir }, dir)).toThrow(
          /Plaintext "token" is not allowed in repository config/
        );
      }

      const legacyDir = path.join(root, "legacy-worker-section");
      await writeJson(path.join(legacyDir, ".projectz.json"), {
        url: "https://a.example.com",
        projectId: "p1",
        worker: { model: "legacy-model" },
      });
      expect(() => parseConfigOrThrow([], { HOME: homeDir }, legacyDir)).toThrow(
        /Unrecognized key.*"worker"/i
      );
    });
  });

  describe("6. Path expansion & relative resolution", () => {
    it("expands ~/ using HOME for worktreeDir, skillPath, tokenFile, and configDir", async () => {
      const { homeDir, repoDir } = await createSandbox();
      const customConfigDir = path.join(homeDir, "custom-pz-cfg");
      await writeJson(
        path.join(customConfigDir, "tilde-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://tilde-paths.example.com",
          projectId: "proj_tilde_paths",
          slugPrefix: "tilde",
          builderToken: "tok_tilde",
        })
      );
      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://tilde-paths.example.com",
        projectId: "proj_tilde_paths",
        tokenFile: "~/custom-pz-cfg/tilde-tokens.json",
        worktreeDir: "~/worktrees/demo",
        skillPath: "~/skills/custom/SKILL.md",
      });

      const resolved = resolveProjectzConfig({
        cli: { configDir: "~/custom-pz-cfg" },
        env: { HOME: homeDir },
        cwd: repoDir,
        useHostHomeFallback: false,
      });
      expect(resolved.configDir).toBe(customConfigDir);
      expect(resolved.worktreeDir).toBe(path.join(homeDir, "worktrees/demo"));
      expect(resolved.skillPath).toBe(path.join(homeDir, "skills/custom/SKILL.md"));
      expect(resolved.tokenProfile?.filePath).toBe(path.join(customConfigDir, "tilde-tokens.json"));
      expect(resolved.token).toBe("tok_tilde");

      const cliCfg = parseConfigOrThrow(
        ["--config-dir", "~/custom-pz-cfg"],
        { HOME: homeDir },
        repoDir
      );
      expect(cliCfg.worktreeDir).toBe(path.join(homeDir, "worktrees/demo"));
      expect(cliCfg.skillPath).toBe(path.join(homeDir, "skills/custom/SKILL.md"));
    });

    it("resolves relative paths from projectRoot in .projectz.json, configDir in config.json, and cwd in CLI/env", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      const subDir = path.join(repoDir, "packages/web");
      await mkdir(subDir, { recursive: true });

      const projTokenFile = path.join(repoDir, "secrets/proj-tokens.json");
      const globalTokenFile = path.join(configDir, "tokens/global-tokens.json");
      const cwdTokenFile = path.join(subDir, "local-tokens.json");

      await writeJson(
        projTokenFile,
        makeTokensFixture({
          baseUrl: "https://rel.example.com",
          projectId: "proj_rel",
          slugPrefix: "rel-proj",
          builderToken: "tok_rel_proj",
        })
      );
      await writeJson(
        globalTokenFile,
        makeTokensFixture({
          baseUrl: "https://rel.example.com",
          projectId: "proj_rel",
          slugPrefix: "rel-global",
          builderToken: "tok_rel_global",
        })
      );
      await writeJson(
        cwdTokenFile,
        makeTokensFixture({
          baseUrl: "https://rel.example.com",
          projectId: "proj_rel",
          slugPrefix: "rel-cwd",
          builderToken: "tok_rel_cwd",
        })
      );

      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://rel.example.com",
        projectId: "proj_rel",
        tokenFile: "./secrets/proj-tokens.json",
        worktreeDir: "./.worktrees",
        skillPath: "./skills/custom/SKILL.md",
      });

      const fromProj = parseConfigOrThrow([], { HOME: homeDir }, subDir);
      expect(fromProj.worktreeDir).toBe(path.join(repoDir, ".worktrees"));
      expect(fromProj.skillPath).toBe(path.join(repoDir, "skills/custom/SKILL.md"));
      expect(fromProj.token).toBe("tok_rel_proj");

      await writeJson(path.join(configDir, "config.json"), {
        projects: {
          [repoDir]: {
            tokenFile: "./tokens/global-tokens.json",
            worktreeDir: "./global-wt",
            skillPath: "./global-skills/SKILL.md",
          },
        },
      });
      const fromGlobal = parseConfigOrThrow([], { HOME: homeDir }, subDir);
      expect(fromGlobal.worktreeDir).toBe(path.join(configDir, "global-wt"));
      expect(fromGlobal.skillPath).toBe(path.join(configDir, "global-skills/SKILL.md"));
      expect(fromGlobal.token).toBe("tok_rel_global");

      const fromCli = parseConfigOrThrow(
        [
          "--token-file",
          "./local-tokens.json",
          "--worktree-dir",
          "./cli-wt",
          "--skill-path",
          "./cli-SKILL.md",
        ],
        { HOME: homeDir },
        subDir
      );
      expect(fromCli.worktreeDir).toBe(path.join(subDir, "cli-wt"));
      expect(fromCli.skillPath).toBe(path.join(subDir, "cli-SKILL.md"));
      expect(fromCli.token).toBe("tok_rel_cwd");
    });
  });

  describe("7. TS-vs-Bash parity", () => {
    it("produces matching url, project, slug, tokenFile, baseBranch, and repoDir between parseWorkerCliArgs and onboard-helper.sh show-config --json", async () => {
      const { homeDir, configDir, repoDir } = await createSandbox();
      const subDir = path.join(repoDir, "apps/api/src");
      await mkdir(path.join(repoDir, ".git"), { recursive: true });
      await mkdir(subDir, { recursive: true });

      const tokenFilePath = path.join(configDir, "parity-app-tokens.json");
      await writeJson(
        tokenFilePath,
        makeTokensFixture({
          baseUrl: "https://parity.example.com",
          projectId: "proj_parity_01",
          slugPrefix: "parity-app",
          triageToken: "tok_p_triage",
          builderToken: "tok_p_builder",
          reviewerToken: "tok_p_reviewer",
        })
      );
      await writeText(
        path.join(repoDir, ".agent/orchestrate.md"),
        [
          "- Projectz URL: `https://parity.example.com`",
          "- Projectz project ID: `proj_parity_01`",
          "- Projectz project key: `PARITY`",
          "- Projectz slug: `parity-app`",
          "- Default branch: `main`",
        ].join("\n")
      );
      await writeJson(path.join(repoDir, ".agent/projectz.json"), {
        baseBranch: "develop",
      });
      await writeJson(path.join(configDir, "config.json"), {
        projects: {
          proj_parity_01: {
            harness: "claude",
          },
        },
      });

      const tsCliConfig = parseConfigOrThrow([], { HOME: homeDir }, subDir);
      const tsResolved = resolveProjectzConfig({
        env: { HOME: homeDir },
        cwd: subDir,
        useHostHomeFallback: false,
      });

      const { stdout } = await execFileAsync(
        "bash",
        [ONBOARD_HELPER_PATH, "show-config", "--json"],
        {
          cwd: subDir,
          env: buildCleanProcessEnv({ HOME: homeDir, PROJECTZ_CONFIG_DIR: configDir }),
        }
      );
      const bashConfig = ShowConfigJsonSchema.parse(JSON.parse(stdout));

      expect(bashConfig.url).toBe(tsCliConfig.url);
      expect(bashConfig.projectId ?? bashConfig.projectKey).toBe(tsCliConfig.project);
      expect(bashConfig.baseBranch).toBe(tsCliConfig.baseBranch);
      expect(bashConfig.repoDir).toBe(tsCliConfig.repoDir);
      expect(bashConfig.slug).toBe(tsResolved.slug);
      expect(bashConfig.tokenFile).toBe(tsResolved.tokenProfile?.filePath);
    });
  });

  describe("8. upload-screenshot.sh config resolution & origin isolation", () => {
    it("resolves PROJECTZ_URL and builder_agent token from project + global config without upload-screenshot.env", async () => {
      const server = await startUploadMockServer();
      cleanups.push(() => server.close());

      const { homeDir, configDir, repoDir } = await createSandbox();
      const subDir = path.join(repoDir, "web/e2e");
      await mkdir(path.join(repoDir, ".git"), { recursive: true });
      await mkdir(subDir, { recursive: true });

      const shotPath = path.join(subDir, "shot.png");
      await writeFile(shotPath, MINIMAL_1X1_PNG);

      await writeText(
        path.join(repoDir, ".agent/orchestrate.md"),
        [
          `- Projectz URL: \`${server.baseUrl}\``,
          "- Projectz project ID: `proj_upload_1`",
          "- Projectz slug: `upload-demo`",
        ].join("\n")
      );
      await writeJson(
        path.join(configDir, "upload-demo-tokens.json"),
        makeTokensFixture({
          baseUrl: server.baseUrl,
          projectId: "proj_upload_1",
          slugPrefix: "upload-demo",
          triageToken: "tok_upload_triage",
          builderToken: "tok_upload_builder_secret",
          reviewerToken: "tok_upload_reviewer",
        })
      );

      const { stdout } = await execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi_123", shotPath], {
        cwd: subDir,
        env: buildCleanProcessEnv({
          HOME: homeDir,
          PROJECTZ_CONFIG_DIR: configDir,
        }),
      });

      expect(stdout.trim()).toBe("![screenshot](https://cdn.example/shot.png)");
      expect(server.uploads).toHaveLength(1);
      expect(server.uploads[0]?.url).toBe("/api/v1/work-items/wi_123/media");
      expect(server.uploads[0]?.authorization).toBe("Bearer tok_upload_builder_secret");
    });

    it("does not send wrong_origin_token from upload-screenshot.env when resolved URL differs from env file URL", async () => {
      const server = await startUploadMockServer();
      cleanups.push(() => server.close());

      const { homeDir, configDir, repoDir } = await createSandbox();
      await mkdir(path.join(repoDir, ".git"), { recursive: true });

      const shotPath = path.join(repoDir, "shot.png");
      await writeFile(shotPath, MINIMAL_1X1_PNG);

      await writeText(
        path.join(configDir, "upload-screenshot.env"),
        "PROJECTZ_URL='https://other.example'\nPROJECTZ_TOKEN='wrong_origin_token'\n"
      );

      // Case A: PROJECTZ_URL set via environment
      await execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi_env_origin", shotPath], {
        cwd: repoDir,
        env: buildCleanProcessEnv({
          HOME: homeDir,
          PROJECTZ_CONFIG_DIR: configDir,
          PROJECTZ_URL: server.baseUrl,
        }),
      });

      expect(server.uploads).toHaveLength(1);
      expect(server.uploads[0]?.authorization).toBeUndefined();

      // Case B: PROJECTZ_URL resolved from .projectz.json
      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: server.baseUrl,
        projectId: "proj_origin_isolated",
      });
      await execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi_cfg_origin", shotPath], {
        cwd: repoDir,
        env: buildCleanProcessEnv({
          HOME: homeDir,
          PROJECTZ_CONFIG_DIR: configDir,
        }),
      });

      expect(server.uploads).toHaveLength(2);
      expect(server.uploads[1]?.authorization).toBeUndefined();
    });

    it("safely parses allowlisted env entries (single-quoted, double-quoted, export, comments) and ignores unknown keys", async () => {
      const server = await startUploadMockServer();
      cleanups.push(() => server.close());

      const { root, homeDir, configDir, repoDir } = await createSandbox();
      const shotPath = path.join(repoDir, "shot.png");
      await writeFile(shotPath, MINIMAL_1X1_PNG);

      const sentinel = path.join(root, "evil-sentinel");
      const envFile = path.join(configDir, "upload-screenshot.env");
      // Intentionally omit trailing newline to verify last-line handling.
      await writeText(
        envFile,
        [
          "# leading comment",
          "   ",
          `  EVIL=$(touch ${sentinel})`,
          "PATH=/nonexistent/evil-path",
          `export PROJECTZ_URL="${server.baseUrl}"`,
          "PROJECTZ_TOKEN='tok'\\''single'",
        ].join("\n")
      );
      await chmod(envFile, 0o600);

      const { stdout, stderr } = await execFileAsync(
        "bash",
        [UPLOAD_SCRIPT_PATH, "wi_safe_single", shotPath],
        {
          cwd: repoDir,
          env: buildCleanProcessEnv({
            HOME: homeDir,
            PROJECTZ_CONFIG_DIR: configDir,
          }),
        }
      );

      expect(stdout.trim()).toBe("![screenshot](https://cdn.example/shot.png)");
      expect(stderr).not.toMatch(/insecure permissions/i);
      await expect(access(sentinel)).rejects.toThrow();
      expect(server.uploads).toHaveLength(1);
      expect(server.uploads[0]?.authorization).toBe("Bearer tok'single");

      // Double-quoted escapes: \", \\, \$, \`
      await writeText(
        envFile,
        [
          `PROJECTZ_URL=${server.baseUrl}`,
          'export PROJECTZ_TOKEN="tok\\"with\\\\slash\\$and\\`tick"',
        ].join("\n")
      );
      await chmod(envFile, 0o600);

      await execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi_safe_double", shotPath], {
        cwd: repoDir,
        env: buildCleanProcessEnv({
          HOME: homeDir,
          PROJECTZ_CONFIG_DIR: configDir,
        }),
      });

      expect(server.uploads).toHaveLength(2);
      expect(server.uploads[1]?.authorization).toBe('Bearer tok"with\\slash$and`tick');
    });

    it("rejects command substitution and invalid syntax in upload-screenshot.env and warns on insecure permissions", async () => {
      const server = await startUploadMockServer();
      cleanups.push(() => server.close());

      const { root, homeDir, configDir, repoDir } = await createSandbox();
      const shotPath = path.join(repoDir, "shot.png");
      await writeFile(shotPath, MINIMAL_1X1_PNG);

      const envFile = path.join(configDir, "upload-screenshot.env");
      const sentinel = path.join(root, "cmd-sub-sentinel");

      const rejectedCases = [
        {
          name: "bare command line",
          content: `PROJECTZ_URL=${server.baseUrl}\ntouch ${sentinel}\n`,
        },
        {
          name: "unquoted command substitution",
          content: `PROJECTZ_URL=${server.baseUrl}\nPROJECTZ_TOKEN=$(touch ${sentinel})\n`,
        },
        {
          name: "double-quoted command substitution",
          content: `PROJECTZ_URL=${server.baseUrl}\nPROJECTZ_TOKEN="$(touch ${sentinel})"\n`,
        },
        {
          name: "double-quoted backtick substitution",
          content: `PROJECTZ_URL=${server.baseUrl}\nPROJECTZ_TOKEN="\`touch ${sentinel}\`"\n`,
        },
        {
          name: "unclosed single quote",
          content: `PROJECTZ_URL=${server.baseUrl}\nPROJECTZ_TOKEN='abc\n`,
        },
        {
          name: "trailing junk after closing quote",
          content: `PROJECTZ_URL=${server.baseUrl}\nPROJECTZ_TOKEN='abc'; touch ${sentinel}\n`,
        },
      ];

      for (const tc of rejectedCases) {
        await writeText(envFile, tc.content);
        await chmod(envFile, 0o600);
        await expect(
          execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi_reject", shotPath], {
            cwd: repoDir,
            env: buildCleanProcessEnv({
              HOME: homeDir,
              PROJECTZ_CONFIG_DIR: configDir,
            }),
          }),
          tc.name
        ).rejects.toThrow();
        await expect(access(sentinel), `${tc.name} sentinel`).rejects.toThrow();
      }
      expect(server.uploads).toHaveLength(0);

      // Single-quoted $(...) is treated strictly as literal text and never executed.
      await writeText(
        envFile,
        `PROJECTZ_URL=${server.baseUrl}\nPROJECTZ_TOKEN='$(touch ${sentinel})'\n`
      );
      await chmod(envFile, 0o644);
      const { stderr: warnStderr } = await execFileAsync(
        "bash",
        [UPLOAD_SCRIPT_PATH, "wi_literal_sq", shotPath],
        {
          cwd: repoDir,
          env: buildCleanProcessEnv({
            HOME: homeDir,
            PROJECTZ_CONFIG_DIR: configDir,
          }),
        }
      );
      await expect(access(sentinel)).rejects.toThrow();
      expect(warnStderr).toMatch(/Warning: insecure permissions \(644\)/);
      expect(server.uploads).toHaveLength(1);
      expect(server.uploads[0]?.authorization).toBe(`Bearer $(touch ${sentinel})`);

      // chmod 0600 suppresses the insecure permissions warning.
      await chmod(envFile, 0o600);
      const { stderr: cleanStderr } = await execFileAsync(
        "bash",
        [UPLOAD_SCRIPT_PATH, "wi_mode_0600", shotPath],
        {
          cwd: repoDir,
          env: buildCleanProcessEnv({
            HOME: homeDir,
            PROJECTZ_CONFIG_DIR: configDir,
          }),
        }
      );
      expect(cleanStderr).not.toMatch(/insecure permissions/i);
    });

    it("passes Authorization bearer token via curl -K - stdin (never argv), handles quotes/backslashes, and rejects CR/LF tokens", async () => {
      const server = await startUploadMockServer();
      cleanups.push(() => server.close());

      const { root, homeDir, configDir, repoDir } = await createSandbox();
      const shotPath = path.join(repoDir, "shot.png");
      await writeFile(shotPath, MINIMAL_1X1_PNG);

      // 1. Fake curl shim to inspect argv and stdin directly.
      const fakeBin = path.join(root, "fake-bin");
      const argvLog = path.join(root, "curl-argv.log");
      const stdinLog = path.join(root, "curl-stdin.log");
      const fakeCurl = path.join(fakeBin, "curl");
      await mkdir(fakeBin, { recursive: true });
      await writeText(
        fakeCurl,
        [
          "#!/usr/bin/env bash",
          `printf '%s\\n' "$@" > "${argvLog}"`,
          `cat > "${stdinLog}"`,
          `printf '%s\\n' '{"media":{"url":"https://cdn.example/shot.png"}}'`,
          "",
        ].join("\n")
      );
      await chmod(fakeCurl, 0o755);

      const secretToken = "super_secret_argv_check_token";
      await execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi_shim", shotPath], {
        cwd: repoDir,
        env: buildCleanProcessEnv({
          HOME: homeDir,
          PROJECTZ_CONFIG_DIR: configDir,
          PROJECTZ_URL: "https://shim.example",
          PROJECTZ_TOKEN: secretToken,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        }),
      });

      const recordedArgv = (await readFile(argvLog, "utf8")).split("\n");
      const recordedStdin = await readFile(stdinLog, "utf8");
      expect(recordedArgv.join("\n")).not.toContain(secretToken);
      const kIdx = recordedArgv.indexOf("-K");
      expect(kIdx).toBeGreaterThanOrEqual(0);
      expect(recordedArgv[kIdx + 1]).toBe("-");
      expect(recordedStdin.trim()).toBe(`header = "Authorization: Bearer ${secretToken}"`);

      // 2. Real curl against mock HTTP server with quote and backslash in token.
      const specialToken = 'tok"with\\slash';
      await execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi_special_tok", shotPath], {
        cwd: repoDir,
        env: buildCleanProcessEnv({
          HOME: homeDir,
          PROJECTZ_CONFIG_DIR: configDir,
          PROJECTZ_URL: server.baseUrl,
          PROJECTZ_TOKEN: specialToken,
        }),
      });
      expect(server.uploads).toHaveLength(1);
      expect(server.uploads[0]?.authorization).toBe(`Bearer ${specialToken}`);

      // 3. Reject tokens containing newline or carriage return before invoking curl.
      for (const badToken of ["tok\ninjected", "tok\rinjected"]) {
        await expect(
          execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi_bad_tok", shotPath], {
            cwd: repoDir,
            env: buildCleanProcessEnv({
              HOME: homeDir,
              PROJECTZ_CONFIG_DIR: configDir,
              PROJECTZ_URL: server.baseUrl,
              PROJECTZ_TOKEN: badToken,
            }),
          })
        ).rejects.toThrow();
      }
      expect(server.uploads).toHaveLength(1);
    });

    it("percent-encodes work_item_id path segments and rejects '.' and '..'", async () => {
      const server = await startUploadMockServer();
      cleanups.push(() => server.close());

      const { homeDir, configDir, repoDir } = await createSandbox();
      const shotPath = path.join(repoDir, "shot.png");
      await writeFile(shotPath, MINIMAL_1X1_PNG);

      await execFileAsync("bash", [UPLOAD_SCRIPT_PATH, "wi 1/2?a=b#c%d+e", shotPath], {
        cwd: repoDir,
        env: buildCleanProcessEnv({
          HOME: homeDir,
          PROJECTZ_CONFIG_DIR: configDir,
          PROJECTZ_URL: server.baseUrl,
        }),
      });

      expect(server.uploads).toHaveLength(1);
      expect(server.uploads[0]?.url).toBe(
        "/api/v1/work-items/wi%201%2F2%3Fa%3Db%23c%25d%2Be/media"
      );

      for (const badId of [".", ".."]) {
        await expect(
          execFileAsync("bash", [UPLOAD_SCRIPT_PATH, badId, shotPath], {
            cwd: repoDir,
            env: buildCleanProcessEnv({
              HOME: homeDir,
              PROJECTZ_CONFIG_DIR: configDir,
              PROJECTZ_URL: server.baseUrl,
            }),
          }),
          `reject work_item_id=${badId}`
        ).rejects.toThrow();
      }
      expect(server.uploads).toHaveLength(1);
    });
  });

  describe("PROJZ-55: --config, triage role blocks, and config inspection", () => {
    it("overrides <configDir>/config.json without fallback and resolves relative paths against dirname(configFile)", async () => {
      const { root, homeDir, configDir, repoDir } = await createSandbox();
      await writeJson(path.join(configDir, "config.json"), {
        url: "https://default-global.example.com",
        projectId: "proj_default_global",
        model: "default-global-model",
        effort: "low",
      });

      const explicitDir = path.join(root, "explicit-configs");
      const explicitRepo = path.join(explicitDir, "repos", "app");
      const explicitTokenFile = path.join(explicitDir, "tokens", "app-tokens.json");
      const explicitSkillPath = path.join(explicitDir, "skills", "custom-SKILL.md");
      const explicitWorktreeDir = path.join(explicitDir, "worktrees");
      await mkdir(explicitRepo, { recursive: true });
      await writeJson(
        explicitTokenFile,
        makeTokensFixture({
          baseUrl: "https://explicit.example.com",
          projectId: "proj_explicit",
          slugPrefix: "explicit",
          builderToken: "tok_explicit_builder",
        })
      );
      await writeText(explicitSkillPath, "# custom skill\n");

      const explicitConfigPath = path.join(explicitDir, "worker.json");
      await writeJson(explicitConfigPath, {
        runtime: "claude",
        model: "explicit-default-model",
        projects: {
          "./repos/app": {
            url: "https://explicit.example.com",
            projectId: "proj_explicit",
            tokenFile: "./tokens/app-tokens.json",
            skillPath: "./skills/custom-SKILL.md",
            worktreeDir: "./worktrees",
            model: "explicit-project-model",
          },
        },
      });

      const fromCli = parseConfigOrThrow(
        ["--config", explicitConfigPath],
        { HOME: homeDir },
        explicitRepo
      );
      expect(fromCli.url).toBe("https://explicit.example.com");
      expect(fromCli.project).toBe("proj_explicit");
      expect(fromCli.token).toBe("tok_explicit_builder");
      expect(fromCli.runtime).toBe("claude");
      expect(fromCli.model).toBe("explicit-project-model");
      expect(fromCli.effort).toBeUndefined();
      expect(fromCli.skillPath).toBe(explicitSkillPath);
      expect(fromCli.worktreeDir).toBe(explicitWorktreeDir);

      // Relative path resolution & matching works even without HOME/configDir.
      const withoutHome = resolveProjectzConfig({
        cli: { configFile: explicitConfigPath },
        env: {},
        cwd: explicitRepo,
        useHostHomeFallback: false,
      });
      expect(withoutHome.configDir).toBeUndefined();
      expect(withoutHome.configFilePath).toBe(explicitConfigPath);
      expect(withoutHome.globalConfigPath).toBe(explicitConfigPath);
      expect(withoutHome.matchedGlobalProjectKey).toBe("./repos/app");
      expect(withoutHome.token).toBe("tok_explicit_builder");
      expect(withoutHome.skillPath).toBe(explicitSkillPath);
      expect(withoutHome.worktreeDir).toBe(explicitWorktreeDir);

      // Env PROJECTZ_CONFIG_FILE and CLI > env > config precedence.
      const fromEnv = parseConfigOrThrow(
        [],
        {
          HOME: homeDir,
          PROJECTZ_CONFIG_FILE: explicitConfigPath,
          PROJECTZ_MODEL: "env-override-model",
        },
        explicitRepo
      );
      expect(fromEnv.model).toBe("env-override-model");
      expect(fromEnv.effort).toBeUndefined();

      const cliBeatsEnvAndConfig = parseConfigOrThrow(
        ["--model", "cli-override-model"],
        {
          HOME: homeDir,
          PROJECTZ_CONFIG_FILE: explicitConfigPath,
          PROJECTZ_MODEL: "env-override-model",
        },
        explicitRepo
      );
      expect(cliBeatsEnvAndConfig.model).toBe("cli-override-model");

      // Non-matching repo does NOT fall back to <configDir>/config.json.
      const unconfigured = inspectWorkerConfig(
        { configFile: explicitConfigPath },
        { HOME: homeDir },
        { cwd: repoDir }
      );
      expect(unconfigured.url).toBeNull();
      expect(unconfigured.project).toBeNull();
      expect(unconfigured.model).toBe("explicit-default-model");
      expect(unconfigured.effort).toBeNull();
      expect(unconfigured.sources.configFilePath).toBe(explicitConfigPath);
      expect(unconfigured.sources.globalConfigPath).toBe(explicitConfigPath);
    });

    it("fails loudly when --config file is missing, a directory, invalid JSON, or invalid schema", async () => {
      const { root, homeDir, repoDir } = await createSandbox();
      const missingPath = path.join(root, "does-not-exist.json");
      const dirPath = path.join(root, "is-a-dir");
      const badJsonPath = path.join(root, "bad-json.json");
      const badSchemaPath = path.join(root, "bad-schema.json");
      await mkdir(dirPath, { recursive: true });
      await writeText(badJsonPath, "{ not valid json");
      await writeJson(badSchemaPath, { unknownField: true });

      expect(() => loadExplicitGlobalFileConfig(missingPath)).toThrow(/Config file not found/);
      expect(() => loadExplicitGlobalFileConfig(dirPath)).toThrow(/Config file not found/);
      expect(() => loadExplicitGlobalFileConfig(badJsonPath)).toThrow(/Invalid JSON/);
      expect(() => loadExplicitGlobalFileConfig(badSchemaPath)).toThrow(/Invalid config file/);

      for (const p of [missingPath, dirPath, badJsonPath, badSchemaPath]) {
        expect(() => parseConfigOrThrow(["--config", p], { HOME: homeDir }, repoDir)).toThrow();
        expect(() =>
          inspectWorkerConfig({ configFile: p }, { HOME: homeDir }, { cwd: repoDir })
        ).toThrow();
      }
    });

    it("resolves triage role config blocks across repo, global, projects override, and --config files", async () => {
      const { root, homeDir, configDir, repoDir } = await createSandbox();

      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://repo.example.com",
        projectId: "proj_pm",
        triage: {
          runtime: "claude",
          model: "repo-pm-model",
          effort: "high",
          agentBin: "/usr/local/bin/repo-claude",
          agentArgs: ["--repo-pm-arg"],
          customCmd: "repo-cmd {model}",
          lane: "platform",
          skill: "custom-pm-skill",
          mcpServer: "repo-triage-mcp",
          actor: "repo-triage-actor",
          maxConcurrency: 2,
        },
      });
      const fromDotProjectz = parseConfigOrThrow(["--role", "triage"], { HOME: homeDir }, repoDir);
      expect(fromDotProjectz.role).toBe("triage");
      expect(fromDotProjectz.runtime).toBe("claude");
      expect(fromDotProjectz.model).toBe("repo-pm-model");
      expect(fromDotProjectz.effort).toBe("high");
      expect(fromDotProjectz.agentBin).toBe("/usr/local/bin/repo-claude");
      expect(fromDotProjectz.agentArgs).toEqual(["--repo-pm-arg"]);
      expect(fromDotProjectz.customCmd).toBe("repo-cmd {model}");
      expect(fromDotProjectz.lane).toBe("platform");
      expect(fromDotProjectz.skill).toBe("custom-pm-skill");
      expect(fromDotProjectz.mcpServer).toBe("repo-triage-mcp");
      expect(fromDotProjectz.maxConcurrency).toBe(2);

      // .agent/projectz.json triage block
      const agentRepo = path.join(root, "agent-pm-repo");
      await writeJson(path.join(agentRepo, ".agent/projectz.json"), {
        url: "https://agent.example.com",
        projectId: "proj_agent_pm",
        triage: {
          runtime: "codex",
          model: "agent-pm-model",
          lane: "backend",
          maxConcurrency: 4,
        },
      });
      const fromAgentProjectz = parseConfigOrThrow(["--role", "triage"], { HOME: homeDir }, agentRepo);
      expect(fromAgentProjectz.runtime).toBe("codex");
      expect(fromAgentProjectz.model).toBe("agent-pm-model");
      expect(fromAgentProjectz.lane).toBe("backend");
      expect(fromAgentProjectz.maxConcurrency).toBe(4);

      // Global config.json defaults + projects[...] triage overrides + token selection by triage.actor
      await writeJson(
        path.join(configDir, "pm-tokens.json"),
        makeTokensFixture({
          baseUrl: "https://global.example.com",
          projectId: "proj_pm",
          slugPrefix: "pm",
          triageToken: "tok_default_triage",
          extraActors: {
            "custom-pm-actor": { role: "triage_agent", token: "tok_custom_triage" },
          },
        })
      );
      await writeJson(path.join(configDir, "config.json"), {
        triage: {
          model: "global-default-pm-model",
          maxConcurrency: 3,
        },
        projects: {
          proj_pm: {
            slug: "pm",
            triage: {
              runtime: "codex",
              model: "global-proj-pm-model",
              effort: "medium",
              agentBin: "/opt/codex",
              agentArgs: ["--global-pm-arg"],
              customCmd: "global-cmd {model}",
              lane: "global-lane",
              skill: "global-pm-skill",
              mcpServer: "global-triage-mcp",
              actor: "custom-pm-actor",
              maxConcurrency: 5,
            },
          },
        },
      });
      const fromGlobal = parseConfigOrThrow(["--role", "triage"], { HOME: homeDir }, repoDir);
      expect(fromGlobal.runtime).toBe("codex");
      expect(fromGlobal.model).toBe("global-proj-pm-model");
      expect(fromGlobal.effort).toBe("medium");
      expect(fromGlobal.agentBin).toBe("/opt/codex");
      expect(fromGlobal.agentArgs).toEqual(["--global-pm-arg"]);
      expect(fromGlobal.customCmd).toBe("global-cmd {model}");
      expect(fromGlobal.lane).toBe("global-lane");
      expect(fromGlobal.skill).toBe("global-pm-skill");
      expect(fromGlobal.mcpServer).toBe("global-triage-mcp");
      expect(fromGlobal.token).toBe("tok_custom_triage");
      expect(fromGlobal.maxConcurrency).toBe(5);

      // Explicit --config triage block: top-level serves as global default when repo has no .projectz.json
      const cleanPmRepo = path.join(root, "clean-pm-repo");
      await mkdir(cleanPmRepo, { recursive: true });
      const explicitPmConfig = path.join(root, "pm-explicit.json");
      await writeJson(explicitPmConfig, {
        url: "https://explicit-pm.example.com",
        projectId: "proj_explicit_pm",
        triage: {
          runtime: "custom",
          model: "explicit-pm-model",
          customCmd: "my-pm --model {model} {prompt}",
          maxConcurrency: 6,
        },
        projects: {
          proj_pm: {
            triage: {
              runtime: "custom",
              model: "explicit-proj-pm-model",
              customCmd: "my-pm-proj --model {model} {prompt}",
              maxConcurrency: 7,
            },
          },
        },
      });
      const fromExplicitDefault = parseConfigOrThrow(
        ["--role", "triage", "--config", explicitPmConfig],
        { HOME: homeDir },
        cleanPmRepo
      );
      expect(fromExplicitDefault.runtime).toBe("custom");
      expect(fromExplicitDefault.model).toBe("explicit-pm-model");
      expect(fromExplicitDefault.customCmd).toBe("my-pm --model {model} {prompt}");
      expect(fromExplicitDefault.maxConcurrency).toBe(6);

      const fromExplicitProject = parseConfigOrThrow(
        ["--role", "triage", "--config", explicitPmConfig],
        { HOME: homeDir },
        repoDir
      );
      expect(fromExplicitProject.runtime).toBe("custom");
      expect(fromExplicitProject.model).toBe("explicit-proj-pm-model");
      expect(fromExplicitProject.customCmd).toBe("my-pm-proj --model {model} {prompt}");
      expect(fromExplicitProject.maxConcurrency).toBe(7);
    });

    it("rejects plaintext triage.token and legacy pm keys in .projectz.json and .agent/projectz.json", async () => {
      const { root, homeDir } = await createSandbox();
      const dotRepo = path.join(root, "dot-pm-token");
      const agentRepo = path.join(root, "agent-pm-token");
      const legacyKeyRepo = path.join(root, "legacy-pm-key");
      const legacyRoleRepo = path.join(root, "legacy-pm-role");

      await writeJson(path.join(dotRepo, ".projectz.json"), {
        url: "https://repo.example.com",
        projectId: "proj_1",
        triage: { token: "pz_secret_should_fail" },
      });
      await writeJson(path.join(agentRepo, ".agent/projectz.json"), {
        url: "https://repo.example.com",
        projectId: "proj_1",
        triage: { token: "pz_secret_should_fail" },
      });
      await writeJson(path.join(legacyKeyRepo, ".projectz.json"), {
        url: "https://repo.example.com",
        projectId: "proj_1",
        pm: { model: "legacy-model" },
      });
      await writeJson(path.join(legacyRoleRepo, ".projectz.json"), {
        url: "https://repo.example.com",
        projectId: "proj_1",
        roles: ["pm", "builder"],
      });

      expect(() => parseConfigOrThrow(["--role", "triage"], { HOME: homeDir }, dotRepo)).toThrow(
        /Plaintext "token" is not allowed/
      );
      expect(() => parseConfigOrThrow(["--role", "triage"], { HOME: homeDir }, agentRepo)).toThrow(
        /Plaintext "token" is not allowed/
      );
      expect(() =>
        parseConfigOrThrow(["--role", "triage"], { HOME: homeDir }, legacyKeyRepo)
      ).toThrow(/Invalid repository config/);
      expect(() =>
        parseConfigOrThrow(["--role", "triage"], { HOME: homeDir }, legacyRoleRepo)
      ).toThrow(/Invalid repository config/);
    });

    it("inspectWorkerConfig, parseWorkerConfigArgs, and formatInspectedWorkerConfig redact secrets and report sources/warnings", async () => {
      const { root, homeDir, repoDir } = await createSandbox();
      const secretToken = "pz_super_secret_token_987654";
      const secretArgToken = "pz_arg_secret_123456";
      const explicitConfigPath = path.join(root, "inspect.json");

      await writeJson(explicitConfigPath, {
        runtime: "claude",
        model: "claude-sonnet-4",
        effort: "high",
        customCmd: `run-agent --api-key=${secretArgToken} --model {model}`,
        agentArgs: ["--flag", `token=${secretArgToken}`],
        token: secretToken,
      });

      const parsed = parseWorkerConfigArgs(
        [
          "--config",
          explicitConfigPath,
          "--role",
          "reviewer",
          "--repo-dir",
          repoDir,
          "--model",
          "override-model",
          "--effort",
          "max",
          "--json",
        ],
        { HOME: homeDir },
        { cwd: repoDir }
      );

      expect(parsed.help).toBe(false);
      if (!parsed.help) {
        expect(parsed.json).toBe(true);
        const cfg = parsed.config;
        expect("token" in cfg).toBe(false);
        expect(cfg.hasToken).toBe(true);
        expect(cfg.url).toBeNull();
        expect(cfg.project).toBeNull();
        expect(cfg.role).toBe("reviewer");
        expect(cfg.model).toBe("override-model");
        expect(cfg.effort).toBe("max");
        expect(cfg.sources.configFilePath).toBe(explicitConfigPath);
        expect(cfg.sources.globalConfigPath).toBe(explicitConfigPath);
        expect(cfg.customCmd).not.toContain(secretArgToken);
        expect(cfg.customCmd).toContain("[REDACTED]");
        expect(cfg.agentArgs.join(" ")).not.toContain(secretArgToken);
        expect(cfg.warnings.some((w) => w.includes("--effort is only applied for agy"))).toBe(true);
        expect(cfg.warnings.some((w) => w.includes("url is not configured"))).toBe(true);
        expect(cfg.warnings.some((w) => w.includes("project is not configured"))).toBe(true);

        const serialized = JSON.stringify(cfg);
        expect(serialized).not.toContain(secretToken);
        expect(serialized).not.toContain(secretArgToken);

        const formatted = formatInspectedWorkerConfig(cfg);
        expect(formatted).toContain("hasToken: true");
        expect(formatted).toContain("role: reviewer");
        expect(formatted).toContain("Warnings:");
        expect(formatted).toContain(explicitConfigPath);
        expect(formatted).not.toContain(secretToken);
        expect(formatted).not.toContain(secretArgToken);
      }

      // Invalid values fail loudly during inspection.
      expect(() =>
        inspectWorkerConfig({ runtime: "bogus" }, { HOME: homeDir }, { cwd: repoDir })
      ).toThrow(/Invalid worker client configuration/);
      expect(() =>
        inspectWorkerConfig({ maxConcurrency: 99 }, { HOME: homeDir }, { cwd: repoDir })
      ).toThrow(/Invalid worker client configuration/);
    });

    it("fails loudly when --config or PROJECTZ_CONFIG_FILE is empty instead of falling back", async () => {
      const { root, homeDir, configDir, repoDir } = await createSandbox();
      await writeJson(path.join(configDir, "config.json"), {
        url: "https://fallback.example.com",
        projectId: "proj_fallback",
      });
      const explicitConfigPath = path.join(root, "explicit.json");
      await writeJson(explicitConfigPath, {
        url: "https://explicit.example.com",
        projectId: "proj_explicit",
      });

      for (const emptyValue of ["", "   "]) {
        expect(() =>
          parseConfigOrThrow(["--config", emptyValue], { HOME: homeDir }, repoDir)
        ).toThrow(/--config path must not be empty/);
        expect(() =>
          inspectWorkerConfig({ configFile: emptyValue }, { HOME: homeDir }, { cwd: repoDir })
        ).toThrow(/--config path must not be empty/);
        expect(() =>
          parseConfigOrThrow([], { HOME: homeDir, PROJECTZ_CONFIG_FILE: emptyValue }, repoDir)
        ).toThrow(/PROJECTZ_CONFIG_FILE must not be empty/);
        expect(() =>
          inspectWorkerConfig(
            {},
            { HOME: homeDir, PROJECTZ_CONFIG_FILE: emptyValue },
            { cwd: repoDir }
          )
        ).toThrow(/PROJECTZ_CONFIG_FILE must not be empty/);
      }

      const cliBeatsEmptyEnv = parseConfigOrThrow(
        ["--config", explicitConfigPath],
        { HOME: homeDir, PROJECTZ_CONFIG_FILE: "" },
        repoDir
      );
      expect(cliBeatsEmptyEnv.url).toBe("https://explicit.example.com");
      expect(cliBeatsEmptyEnv.project).toBe("proj_explicit");
    });

    it("redacts space-separated and quoted secret flag values in agentArgs and customCmd", async () => {
      const { root, homeDir, repoDir } = await createSandbox();
      const apiSecret = "sk_live_space_secret_111";
      const tokenSecret = "tok_live_space_secret_222";
      const quotedDoubleSecret = "double quoted secret 333";
      const quotedSingleSecret = "single quoted secret 444";
      const explicitConfigPath = path.join(root, "redact-flags.json");

      await writeJson(explicitConfigPath, {
        runtime: "custom",
        model: "keep-me",
        customCmd: `run-agent --api-key ${apiSecret} --token "${quotedDoubleSecret}" --client-secret '${quotedSingleSecret}' --password {password} --auth-token [REDACTED] --model {model}`,
        agentArgs: [
          "--api-key",
          apiSecret,
          "--token",
          tokenSecret,
          "--secret",
          "{model}",
          "--password",
          "--model",
          "keep-me",
        ],
      });

      const parsed = parseWorkerConfigArgs(
        ["--config", explicitConfigPath, "--repo-dir", repoDir, "--json"],
        { HOME: homeDir },
        { cwd: repoDir }
      );
      expect(parsed.help).toBe(false);
      if (!parsed.help) {
        const cfg = parsed.config;
        expect(cfg.agentArgs).toEqual([
          "--api-key",
          "[REDACTED]",
          "--token",
          "[REDACTED]",
          "--secret",
          "{model}",
          "--password",
          "--model",
          "keep-me",
        ]);
        expect(cfg.customCmd).toBe(
          "run-agent --api-key [REDACTED] --token \"[REDACTED]\" --client-secret '[REDACTED]' --password {password} --auth-token [REDACTED] --model {model}"
        );
        const serialized = JSON.stringify(cfg);
        expect(serialized).not.toContain(apiSecret);
        expect(serialized).not.toContain(tokenSecret);
        expect(serialized).not.toContain(quotedDoubleSecret);
        expect(serialized).not.toContain(quotedSingleSecret);
      }
    });

    it("supports config --json across built cli.js, reviewer-cli.js, and triage-cli.js and exits non-zero for missing --config", async () => {
      const { root, homeDir, repoDir } = await createSandbox();
      const outDir = path.join(root, "dist");
      await build({
        configFile: path.join(REPO_ROOT, "worker-client/vite.config.ts"),
        logLevel: "silent",
        build: { outDir },
      });

      const explicitConfigPath = path.join(root, "subproc.json");
      await writeJson(explicitConfigPath, {
        url: "https://subproc.example.com",
        projectId: "proj_subproc",
        token: "pz_subproc_secret_value",
        builder: { model: "builder-subproc-model" },
        reviewer: { model: "reviewer-subproc-model" },
        triage: { model: "pm-subproc-model" },
      });

      const cliEntries: Array<[string, string, string]> = [
        ["cli.js", "builder", "builder-subproc-model"],
        ["reviewer-cli.js", "reviewer", "reviewer-subproc-model"],
        ["triage-cli.js", "triage", "pm-subproc-model"],
      ];

      for (const [filename, expectedRole, expectedModel] of cliEntries) {
        const scriptPath = path.join(outDir, filename);
        const { stdout } = await execFileAsync(
          process.execPath,
          [scriptPath, "config", "--json", "--config", explicitConfigPath, "--repo-dir", repoDir],
          {
            cwd: repoDir,
            env: buildCleanProcessEnv({ HOME: homeDir }),
          }
        );
        expect(stdout).not.toContain("pz_subproc_secret_value");
        const data = JSON.parse(stdout) as Record<string, unknown>;
        expect(data.role).toBe(expectedRole);
        expect(data.model).toBe(expectedModel);
        expect(data.hasToken).toBe(true);
        expect("token" in data).toBe(false);
        expect((data.sources as Record<string, unknown>).configFilePath).toBe(explicitConfigPath);
      }

      const missingConfig = path.join(root, "no-such-config.json");
      await expect(
        execFileAsync(
          process.execPath,
          [path.join(outDir, "cli.js"), "config", "--json", "--config", missingConfig],
          {
            cwd: repoDir,
            env: buildCleanProcessEnv({ HOME: homeDir }),
          }
        )
      ).rejects.toThrow(/Config file not found/);
    }, 30_000);
  });

  describe("PROJZ-66: grok runtime, per-role runtimes, and cross-runtime option isolation", () => {
    it("resolves per-role runtime overrides across .projectz.json, .agent/projectz.json, config.json, projects[...], and --config", async () => {
      const { root, homeDir, configDir, repoDir } = await createSandbox();

      // 1. .projectz.json
      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://roles.example.com",
        projectId: "proj_rt",
        runtime: "codex",
        builder: { runtime: "grok" },
        reviewer: { runtime: "claude" },
      });
      const dotInspected = inspectWorkerConfig({ role: "builder" }, { HOME: homeDir }, { cwd: repoDir });
      expect(dotInspected.runtime).toBe("grok");
      expect(dotInspected.builderRuntime).toBe("grok");
      expect(dotInspected.reviewerRuntime).toBe("claude");
      expect(dotInspected.triageRuntime).toBe("codex");

      // 2. .agent/projectz.json
      const agentRepo = path.join(root, "agent-rt-repo");
      await writeJson(path.join(agentRepo, ".agent/projectz.json"), {
        url: "https://roles.example.com",
        projectId: "proj_agent_rt",
        triage: { runtime: "grok" },
        builder: { runtime: "claude" },
      });
      const agentInspected = inspectWorkerConfig({ role: "triage" }, { HOME: homeDir }, { cwd: agentRepo });
      expect(agentInspected.runtime).toBe("grok");
      expect(agentInspected.builderRuntime).toBe("claude");
      expect(agentInspected.reviewerRuntime).toBe("agy");
      expect(agentInspected.triageRuntime).toBe("grok");

      // 3. Global config.json + projects[...]
      await writeJson(path.join(configDir, "config.json"), {
        runtime: "agy",
        triage: { runtime: "codex" },
        projects: {
          proj_rt: {
            reviewer: { runtime: "grok" },
          },
        },
      });
      const globalInspected = inspectWorkerConfig(
        { role: "reviewer" },
        { HOME: homeDir },
        { cwd: repoDir }
      );
      expect(globalInspected.runtime).toBe("grok");
      expect(globalInspected.builderRuntime).toBe("grok");
      expect(globalInspected.reviewerRuntime).toBe("grok");
      expect(globalInspected.triageRuntime).toBe("codex");

      // CLI --runtime overrides only the active role runtime
      const cliOverride = inspectWorkerConfig(
        { role: "builder", runtime: "custom" },
        { HOME: homeDir },
        { cwd: repoDir }
      );
      expect(cliOverride.runtime).toBe("custom");
      expect(cliOverride.builderRuntime).toBe("custom");
      expect(cliOverride.reviewerRuntime).toBe("grok");
      expect(cliOverride.triageRuntime).toBe("codex");

      // 4. Explicit --config
      const cleanExplicitRepo = path.join(root, "explicit-rt-repo");
      await mkdir(cleanExplicitRepo, { recursive: true });
      const explicitConfigPath = path.join(root, "rt-explicit.json");
      await writeJson(explicitConfigPath, {
        url: "https://explicit-rt.example.com",
        projectId: "proj_explicit_rt",
        builder: { runtime: "grok" },
        reviewer: { runtime: "codex" },
        triage: { runtime: "claude" },
      });
      const explicitInspected = inspectWorkerConfig(
        { configFile: explicitConfigPath, role: "reviewer" },
        { HOME: homeDir },
        { cwd: cleanExplicitRepo }
      );
      expect(explicitInspected.runtime).toBe("codex");
      expect(explicitInspected.builderRuntime).toBe("grok");
      expect(explicitInspected.reviewerRuntime).toBe("codex");
      expect(explicitInspected.triageRuntime).toBe("claude");
    });

    it("isolates model, effort, agentBin, agentArgs, and customCmd across runtime overrides", async () => {
      const { root, homeDir, configDir, repoDir } = await createSandbox();

      // Role override isolates lower runtime options
      await writeJson(path.join(repoDir, ".projectz.json"), {
        url: "https://iso.example.com",
        projectId: "proj_iso",
        runtime: "claude",
        model: "claude-sonnet-4",
        effort: "medium",
        agentBin: "/opt/claude",
        agentArgs: ["--claude-flag"],
        customCmd: "claude-custom {prompt}",
        reviewer: {
          runtime: "grok",
        },
      });
      const roleOverride = parseConfigOrThrow(["--role", "reviewer"], { HOME: homeDir }, repoDir);
      expect(roleOverride.runtime).toBe("grok");
      expect(roleOverride.model).toBeUndefined();
      expect(roleOverride.effort).toBeUndefined();
      expect(roleOverride.agentBin).toBeUndefined();
      expect(roleOverride.agentArgs).toEqual([]);
      expect(roleOverride.customCmd).toBeUndefined();

      // CLI --runtime isolates lower runtime options while still appending cli.agentArgs
      const cliOverride = parseConfigOrThrow(
        ["--role", "builder", "--runtime", "grok", "--agent-arg", "--grok-cli"],
        { HOME: homeDir },
        repoDir
      );
      expect(cliOverride.runtime).toBe("grok");
      expect(cliOverride.model).toBeUndefined();
      expect(cliOverride.effort).toBeUndefined();
      expect(cliOverride.agentBin).toBeUndefined();
      expect(cliOverride.agentArgs).toEqual(["--grok-cli"]);
      expect(cliOverride.customCmd).toBeUndefined();

      // env PROJECTZ_RUNTIME isolates lower runtime options
      const envOverride = parseConfigOrThrow(
        ["--role", "builder"],
        { HOME: homeDir, PROJECTZ_RUNTIME: "grok" },
        repoDir
      );
      expect(envOverride.runtime).toBe("grok");
      expect(envOverride.model).toBeUndefined();
      expect(envOverride.effort).toBeUndefined();
      expect(envOverride.agentBin).toBeUndefined();
      expect(envOverride.agentArgs).toEqual([]);
      expect(envOverride.customCmd).toBeUndefined();

      // CLI --model without --runtime still applies over env PROJECTZ_RUNTIME
      const cliModelOverEnvRuntime = parseConfigOrThrow(
        ["--role", "builder", "--model", "grok-4"],
        { HOME: homeDir, PROJECTZ_RUNTIME: "grok" },
        repoDir
      );
      expect(cliModelOverEnvRuntime.runtime).toBe("grok");
      expect(cliModelOverEnvRuntime.model).toBe("grok-4");
      expect(cliModelOverEnvRuntime.effort).toBeUndefined();
      expect(cliModelOverEnvRuntime.agentBin).toBeUndefined();
      expect(cliModelOverEnvRuntime.agentArgs).toEqual([]);
      expect(cliModelOverEnvRuntime.customCmd).toBeUndefined();

      // Untagged lower layer inheriting implicit agy does not leak into --runtime grok
      const untaggedRepo = path.join(root, "untagged-repo");
      await writeJson(path.join(untaggedRepo, ".projectz.json"), {
        url: "https://untagged.example.com",
        projectId: "proj_untagged",
        model: "implicit-agy-model",
        effort: "high",
        agentBin: "/opt/agy",
        agentArgs: ["--agy-only"],
        customCmd: "agy-cmd {prompt}",
      });
      const untaggedToGrok = parseConfigOrThrow(
        ["--runtime", "grok"],
        { HOME: homeDir },
        untaggedRepo
      );
      expect(untaggedToGrok.runtime).toBe("grok");
      expect(untaggedToGrok.model).toBeUndefined();
      expect(untaggedToGrok.effort).toBeUndefined();
      expect(untaggedToGrok.agentBin).toBeUndefined();
      expect(untaggedToGrok.agentArgs).toEqual([]);
      expect(untaggedToGrok.customCmd).toBeUndefined();

      // Compatible lower layer matching overridden runtime still inherits
      await writeJson(path.join(configDir, "config.json"), {
        runtime: "grok",
        model: "grok-base",
        effort: "high",
        agentBin: "/opt/grok-base",
        agentArgs: ["--grok-base"],
        customCmd: "grok-base {prompt}",
      });
      const compatRepo = path.join(root, "compat-repo");
      await writeJson(path.join(compatRepo, ".projectz.json"), {
        url: "https://compat.example.com",
        projectId: "proj_compat",
        runtime: "claude",
        model: "claude-middle",
        effort: "low",
        agentBin: "/opt/claude-middle",
        agentArgs: ["--claude-middle"],
        customCmd: "claude-middle {prompt}",
      });
      const compatGrok = parseConfigOrThrow(
        ["--runtime", "grok", "--agent-arg", "--tail"],
        { HOME: homeDir },
        compatRepo
      );
      expect(compatGrok.runtime).toBe("grok");
      expect(compatGrok.model).toBe("grok-base");
      expect(compatGrok.effort).toBe("high");
      expect(compatGrok.agentBin).toBe("/opt/grok-base");
      expect(compatGrok.agentArgs).toEqual(["--grok-base", "--tail"]);
      expect(compatGrok.customCmd).toBe("grok-base {prompt}");
    });

    it("reports per-role runtimes in formatInspectedWorkerConfig and rejects invalid non-active role runtime", async () => {
      const { root, homeDir, repoDir } = await createSandbox();
      const validCfgPath = path.join(root, "valid-roles.json");
      await writeJson(validCfgPath, {
        url: "https://fmt.example.com",
        projectId: "proj_fmt",
        builder: { runtime: "grok" },
        reviewer: { runtime: "claude" },
        triage: { runtime: "codex" },
      });
      const inspected = inspectWorkerConfig(
        { configFile: validCfgPath, role: "builder" },
        { HOME: homeDir },
        { cwd: repoDir }
      );
      expect(inspected.runtime).toBe("grok");
      expect(inspected.builderRuntime).toBe("grok");
      expect(inspected.reviewerRuntime).toBe("claude");
      expect(inspected.triageRuntime).toBe("codex");
      const formatted = formatInspectedWorkerConfig(inspected);
      expect(formatted).toContain("runtime: grok");
      expect(formatted).toContain("builderRuntime: grok");
      expect(formatted).toContain("reviewerRuntime: claude");
      expect(formatted).toContain("triageRuntime: codex");

      const invalidRoleCfgPath = path.join(root, "invalid-role-rt.json");
      await writeJson(invalidRoleCfgPath, {
        url: "https://fmt.example.com",
        projectId: "proj_fmt",
        builder: { runtime: "grok" },
        reviewer: { runtime: "not-a-runtime" },
      });
      expect(() =>
        inspectWorkerConfig(
          { configFile: invalidRoleCfgPath, role: "builder" },
          { HOME: homeDir },
          { cwd: repoDir }
        )
      ).toThrow(/Invalid/);
    });
  });
});
