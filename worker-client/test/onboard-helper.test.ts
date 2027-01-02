import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const HELPER_PATH = path.join(REPO_ROOT, "skills/projectz-onboard/onboard-helper.sh");

interface MockActorRecord {
  id: string;
  displayName: string;
  role: string;
  scopes: string[];
  token: string;
}

interface MockServerHandle {
  baseUrl: string;
  actorsByToken: Map<string, MockActorRecord>;
  actorsById: Map<string, MockActorRecord>;
  mcpCalls: Array<{
    actorId: string | null;
    method: string;
    toolName?: string;
    args?: Record<string, unknown>;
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

async function startMockControlPlane(options?: {
  devMode?: boolean;
  sseMcp?: boolean;
  healthStatus?: number;
  healthVersion?: string | null;
}): Promise<MockServerHandle> {
  const devMode = options?.devMode ?? false;
  const sseMcp = options?.sseMcp ?? true;
  const healthStatus = options?.healthStatus ?? 200;
  const healthVersion = options?.healthVersion;
  const actorsByToken = new Map<string, MockActorRecord>();
  const actorsById = new Map<string, MockActorRecord>();
  const mcpCalls: MockServerHandle["mcpCalls"] = [];
  let tokenCounter = 0;

  const adminToken = "apm_admin_secret_token_001";
  const adminActor: MockActorRecord = {
    id: "human-admin",
    displayName: "Admin",
    role: "human",
    scopes: ["*"],
    token: adminToken,
  };
  actorsByToken.set(adminToken, adminActor);
  actorsById.set(adminActor.id, adminActor);

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const method = req.method ?? "GET";
    const authHeader = req.headers.authorization;
    const bearerMatch = typeof authHeader === "string" ? /^Bearer\s+(.+)$/i.exec(authHeader) : null;
    const bearerToken = bearerMatch?.[1]?.trim() ?? null;
    const actor = bearerToken ? (actorsByToken.get(bearerToken) ?? null) : null;

    if (method === "GET" && url === "/api/v1/health") {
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

    if (method === "GET" && url === "/api/v1/config") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ devMode }));
      return;
    }

    if (method === "GET" && url === "/api/v1/me") {
      if (!devMode && !actor) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      const resolved = actor ?? {
        id: "dev-human",
        displayName: "Local Developer",
        role: "human",
        scopes: ["*"],
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ actor: resolved }));
      return;
    }

    if (method === "POST" && url === "/api/v1/actors") {
      if (!devMode && (!actor || actor.role !== "human")) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Admin required" } }));
        return;
      }
      const rawBody = await readRequestBody(req);
      const parsed = JSON.parse(rawBody) as {
        id: string;
        displayName: string;
        role: string;
        scopes: string[];
      };
      if (actorsById.has(parsed.id)) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "CONFLICT", message: "Actor exists" } }));
        return;
      }
      tokenCounter += 1;
      const mintedToken = `apm_minted_${parsed.role}_${tokenCounter}_secret`;
      const created: MockActorRecord = {
        id: parsed.id,
        displayName: parsed.displayName,
        role: parsed.role,
        scopes: parsed.scopes,
        token: mintedToken,
      };
      actorsById.set(created.id, created);
      actorsByToken.set(mintedToken, created);
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          actor: {
            id: created.id,
            displayName: created.displayName,
            role: created.role,
            scopes: created.scopes,
          },
          token: mintedToken,
        })
      );
      return;
    }

    if (method === "POST" && url === "/mcp") {
      if (!devMode && !actor) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }));
        return;
      }
      const rawBody = await readRequestBody(req);
      const rpc = JSON.parse(rawBody) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      mcpCalls.push({
        actorId: actor?.id ?? null,
        method: rpc.method,
        toolName: rpc.params?.name,
        args: rpc.params?.arguments,
      });

      let payload: Record<string, unknown>;
      if (rpc.method === "initialize") {
        payload = {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            serverInfo: { name: "agent-pm-control-plane", version: "0.1.0" },
          },
        };
      } else if (rpc.method === "tools/call") {
        const toolName = rpc.params?.name ?? "";
        const scopes = new Set(actor?.scopes ?? ["*"]);
        const allowed = scopes.has("*") || scopes.has("tasks:read");
        if (!allowed) {
          payload = {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              isError: true,
              content: [{ type: "text", text: "Forbidden: missing tasks:read" }],
            },
          };
        } else if (toolName === "list_ready_tasks" || toolName === "list_review_tasks") {
          const resultObj = { items: [] };
          payload = {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: JSON.stringify(resultObj) }],
              structuredContent: resultObj,
            },
          };
        } else {
          payload = {
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: `Unknown tool: ${toolName}` },
          };
        }
      } else {
        payload = {
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32601, message: `Unknown method: ${rpc.method}` },
        };
      }

      if (sseMcp) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Mcp-Session-Id": "sess-test-1",
        });
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
      } else {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Mcp-Session-Id": "sess-test-1",
        });
        res.end(JSON.stringify(payload));
      }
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
    throw new Error("Unexpected server address");
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    actorsByToken,
    actorsById,
    mcpCalls,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function runHelper(
  args: string[],
  envOverrides: Record<string, string | undefined>,
  options?: { cwd?: string }
): Promise<{ stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("PROJECTZ_") && k !== "PM_ADMIN_TOKEN") {
      cleanEnv[k] = v;
    }
  }
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) {
      delete cleanEnv[k];
    } else {
      cleanEnv[k] = v;
    }
  }
  return execFileAsync("bash", [HELPER_PATH, ...args], { env: cleanEnv, cwd: options?.cwd });
}

async function runHelperExpectFail(
  args: string[],
  envOverrides: Record<string, string | undefined>,
  options?: { cwd?: string }
): Promise<{ stderr: string; stdout: string }> {
  try {
    const res = await runHelper(args, envOverrides, options);
    throw new Error(`Expected command to fail, succeeded with: ${res.stdout}`);
  } catch (err) {
    const execErr = err as { stdout?: string; stderr?: string; code?: number };
    if (typeof execErr.code !== "number" || execErr.code === 0) {
      throw err;
    }
    return {
      stdout: execErr.stdout ?? "",
      stderr: execErr.stderr ?? "",
    };
  }
}

describe("onboard-helper.sh", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  async function createSandbox(): Promise<{
    homeDir: string;
    configDir: string;
    env: Record<string, string>;
  }> {
    const root = await mkdtemp(path.join(os.tmpdir(), "projectz-onboard-test-"));
    const homeDir = path.join(root, "home");
    const configDir = path.join(root, "config");
    cleanups.push(async () => {
      await rm(root, { recursive: true, force: true });
    });
    return {
      homeDir,
      configDir,
      env: {
        HOME: homeDir,
        PROJECTZ_CONFIG_DIR: configDir,
      },
    };
  }

  it("checks health/config, provisions 3 scoped actors without leaking secrets, and links skills across all harnesses", async () => {
    const server = await startMockControlPlane();
    cleanups.push(() => server.close());
    const sandbox = await createSandbox();

    const checkRes = await runHelper(["check", "--url", `${server.baseUrl}/`], sandbox.env);
    expect(checkRes.stdout.trim()).toBe("health=ok service=agent-pm-control-plane devMode=false");

    const provRes = await runHelper(
      [
        "provision-actors",
        "--url",
        server.baseUrl,
        "--slug",
        "demo-app",
        "--project-id",
        "proj_1",
        "--repo-id",
        "repo_1",
      ],
      {
        ...sandbox.env,
        PM_ADMIN_TOKEN: "apm_admin_secret_token_001",
      }
    );

    expect(provRes.stdout).toContain("actor=demo-app-triage role=triage_agent status=created");
    expect(provRes.stdout).toContain("actor=demo-app-builder role=builder_agent status=created");
    expect(provRes.stdout).toContain("actor=demo-app-reviewer role=reviewer_agent status=created");
    expect(provRes.stdout).not.toContain("apm_minted_");
    expect(provRes.stderr).not.toContain("apm_minted_");

    const tokensFile = path.join(sandbox.configDir, "demo-app-tokens.json");
    const tokensStat = await stat(tokensFile);
    expect(tokensStat.mode & 0o777).toBe(0o600);

    const tokensJson = JSON.parse(await readFile(tokensFile, "utf8")) as {
      baseUrl: string;
      mcpEndpoint: string;
      projectId: string;
      repoId: string;
      actors: Record<string, { role: string; token: string }>;
    };
    expect(tokensJson.baseUrl).toBe(server.baseUrl);
    expect(tokensJson.mcpEndpoint).toBe(`${server.baseUrl}/mcp`);
    expect(tokensJson.projectId).toBe("proj_1");
    expect(tokensJson.repoId).toBe("repo_1");
    expect(Object.keys(tokensJson.actors).sort()).toEqual([
      "demo-app-builder",
      "demo-app-reviewer",
      "demo-app-triage",
    ]);

    const uniqueTokens = new Set(Object.values(tokensJson.actors).map((a) => a.token));
    expect(uniqueTokens.size).toBe(3);

    const uploadEnvFile = path.join(sandbox.configDir, "upload-screenshot.env");
    const uploadEnvStat = await stat(uploadEnvFile);
    expect(uploadEnvStat.mode & 0o777).toBe(0o600);
    const uploadEnvContent = await readFile(uploadEnvFile, "utf8");
    expect(uploadEnvContent).toContain(`PROJECTZ_URL='${server.baseUrl}'`);
    expect(uploadEnvContent).toContain(
      `PROJECTZ_TOKEN='${tokensJson.actors["demo-app-builder"]?.token}'`
    );

    const rerunProv = await runHelper(
      ["provision-actors", "--url", server.baseUrl, "--slug", "demo-app", "--project-id", "proj_1"],
      {
        ...sandbox.env,
        PM_ADMIN_TOKEN: "apm_admin_secret_token_001",
      }
    );
    expect(rerunProv.stdout).toContain("actor=demo-app-triage role=triage_agent status=preserved");
    expect(rerunProv.stdout).toContain(
      "actor=demo-app-builder role=builder_agent status=preserved"
    );
    expect(rerunProv.stdout).toContain(
      "actor=demo-app-reviewer role=reviewer_agent status=preserved"
    );

    const linkRes = await runHelper(["link-skills", "--harness", "all"], sandbox.env);
    expect(linkRes.stdout).toContain("status=created");

    for (const dir of [
      path.join(sandbox.homeDir, ".gemini/config/skills"),
      path.join(sandbox.homeDir, ".claude/skills"),
      path.join(sandbox.homeDir, ".codex/skills"),
      path.join(sandbox.homeDir, ".grok/skills"),
    ]) {
      for (const skillName of [
        "projectz-onboard",
        "projectz-pm",
        "projectz-builder",
        "projectz-review-gate",
        "projectz-upload-screenshot",
      ]) {
        const dest = path.join(dir, skillName);
        const linkStat = await lstat(dest);
        expect(linkStat.isSymbolicLink()).toBe(true);
        expect(await readlink(dest)).toBe(path.join(REPO_ROOT, "skills", skillName));
      }
    }
  });

  it("configures distinct per-role MCP servers across all harnesses, cleans matching legacy entry, and passes multi-role smoke-mcp", async () => {
    const server = await startMockControlPlane({ sseMcp: true });
    cleanups.push(() => server.close());
    const sandbox = await createSandbox();

    await runHelper(
      [
        "provision-actors",
        "--url",
        server.baseUrl,
        "--slug",
        "demo-app",
        "--project-id",
        "proj_1",
        "--repo-id",
        "repo_1",
      ],
      {
        ...sandbox.env,
        PM_ADMIN_TOKEN: "apm_admin_secret_token_001",
      }
    );

    const agyConfigPath = path.join(sandbox.homeDir, ".gemini/config/mcp_config.json");
    const claudeConfigPath = path.join(sandbox.homeDir, ".claude.json");
    const codexConfigPath = path.join(sandbox.homeDir, ".codex/config.toml");
    const grokConfigPath = path.join(sandbox.homeDir, ".grok/config.toml");

    await runHelper(["link-skills", "--harness", "all"], sandbox.env);

    // Seed pre-existing unrelated entries + matching-URL legacy "projectz" entries
    await writeFile(
      agyConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            unrelated: { url: "https://other.example/mcp" },
            projectz: {
              url: `${server.baseUrl}/mcp`,
              headers: { Authorization: "Bearer stale-legacy-token" },
            },
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
    await writeFile(
      claudeConfigPath,
      JSON.stringify(
        {
          numStartups: 5,
          mcpServers: {
            other: { type: "http", url: "https://other.example/mcp" },
            projectz: {
              type: "http",
              url: `${server.baseUrl}/mcp`,
              headers: { Authorization: "Bearer stale-legacy-token" },
            },
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
    const codexDir = path.join(sandbox.homeDir, ".codex");
    await writeFile(
      codexConfigPath,
      [
        "# Existing Codex config",
        'model = "gpt-5"',
        "",
        "[mcp_servers.other]",
        'url = "https://other.example/mcp"',
        "",
        "[mcp_servers.projectz]",
        `url = "${server.baseUrl}/mcp"`,
        'bearer_token_env_var = "PROJECTZ_TOKEN"',
        "",
        "[[custom_profiles]]",
        'name = "default"',
        'url = "https://profile.example/unused"',
        "",
      ].join("\n")
    );
    expect(existsSync(codexDir)).toBe(true);
    const grokDir = path.join(sandbox.homeDir, ".grok");
    await mkdir(grokDir, { recursive: true });
    await writeFile(
      grokConfigPath,
      [
        "[marketplace]",
        'auto_update = true',
        "",
        "[[marketplace.sources]]",
        'name = "official"',
        'url = "https://marketplace.example/grok"',
        "",
        "[mcp_servers.other]",
        'url = "https://other.example/mcp"',
        "enabled = true",
        "",
        "[mcp_servers.other.headers]",
        'Authorization = "Bearer keep-other-token"',
        "",
        "[mcp_servers.projectz]",
        `url = "${server.baseUrl}/mcp"`,
        "enabled = true",
        "",
        "[mcp_servers.projectz.headers]",
        'Authorization = "Bearer stale-legacy-grok-token"',
        "",
      ].join("\n")
    );

    const cfgRes = await runHelper(
      ["configure-mcp", "--harness", "all", "--slug", "demo-app"],
      sandbox.env
    );

    expect(cfgRes.stdout).toContain("harness=antigravity");
    expect(cfgRes.stdout).toContain("harness=claude");
    expect(cfgRes.stdout).toContain("harness=codex");
    expect(cfgRes.stdout).toContain("harness=grok");
    expect(cfgRes.stdout).toContain("legacy_removed=projectz");
    expect(cfgRes.stdout).not.toContain("apm_minted_");
    expect(cfgRes.stderr).not.toContain("apm_minted_");

    const tokensJson = JSON.parse(
      await readFile(path.join(sandbox.configDir, "demo-app-tokens.json"), "utf8")
    ) as {
      actors: Record<string, { token: string }>;
    };
    const triageToken = tokensJson.actors["demo-app-triage"]?.token ?? "";
    const builderToken = tokensJson.actors["demo-app-builder"]?.token ?? "";
    const reviewerToken = tokensJson.actors["demo-app-reviewer"]?.token ?? "";

    // Verify Antigravity config
    expect((await stat(agyConfigPath)).mode & 0o777).toBe(0o600);
    const agyCfg = JSON.parse(await readFile(agyConfigPath, "utf8")) as {
      mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
    };
    expect(agyCfg.mcpServers.unrelated).toEqual({ url: "https://other.example/mcp" });
    expect(agyCfg.mcpServers.projectz).toBeUndefined();
    expect(agyCfg.mcpServers["projectz-triage"]).toEqual({
      url: `${server.baseUrl}/mcp`,
      headers: { Authorization: `Bearer ${triageToken}` },
    });
    expect(agyCfg.mcpServers["projectz-builder"]).toEqual({
      url: `${server.baseUrl}/mcp`,
      headers: { Authorization: `Bearer ${builderToken}` },
    });
    expect(agyCfg.mcpServers["projectz-reviewer"]).toEqual({
      url: `${server.baseUrl}/mcp`,
      headers: { Authorization: `Bearer ${reviewerToken}` },
    });

    // Verify Claude config
    expect((await stat(claudeConfigPath)).mode & 0o777).toBe(0o600);
    const claudeCfg = JSON.parse(await readFile(claudeConfigPath, "utf8")) as {
      numStartups: number;
      mcpServers: Record<string, { type: string; url: string; headers: { Authorization: string } }>;
    };
    expect(claudeCfg.numStartups).toBe(5);
    expect(claudeCfg.mcpServers.other).toBeDefined();
    expect(claudeCfg.mcpServers.projectz).toBeUndefined();
    expect(claudeCfg.mcpServers["projectz-triage"]?.type).toBe("http");
    expect(claudeCfg.mcpServers["projectz-builder"]?.headers.Authorization).toBe(
      `Bearer ${builderToken}`
    );
    expect(claudeCfg.mcpServers["projectz-reviewer"]?.headers.Authorization).toBe(
      `Bearer ${reviewerToken}`
    );

    // Verify Codex config + env file
    const codexToml = await readFile(codexConfigPath, "utf8");
    expect(codexToml).toContain("# Existing Codex config");
    expect(codexToml).toContain("[mcp_servers.other]");
    expect(codexToml).not.toContain("[mcp_servers.projectz]");
    expect(codexToml).toContain("[[custom_profiles]]");
    expect(codexToml).toContain('name = "default"');
    expect(codexToml).toContain("[mcp_servers.projectz-triage]");
    expect(codexToml).toContain('bearer_token_env_var = "PROJECTZ_TRIAGE_TOKEN"');
    expect(codexToml).toContain("[mcp_servers.projectz-builder]");
    expect(codexToml).toContain('bearer_token_env_var = "PROJECTZ_BUILDER_TOKEN"');
    expect(codexToml).toContain("[mcp_servers.projectz-reviewer]");
    expect(codexToml).toContain('bearer_token_env_var = "PROJECTZ_REVIEWER_TOKEN"');

    const codexEnvPath = path.join(sandbox.configDir, "demo-app-mcp.env");
    expect((await stat(codexEnvPath)).mode & 0o777).toBe(0o600);
    const codexEnvRaw = await readFile(codexEnvPath, "utf8");
    expect(codexEnvRaw).toContain(`export PROJECTZ_TRIAGE_TOKEN='${triageToken}'`);
    expect(codexEnvRaw).toContain(`export PROJECTZ_BUILDER_TOKEN='${builderToken}'`);
    expect(codexEnvRaw).toContain(`export PROJECTZ_REVIEWER_TOKEN='${reviewerToken}'`);

    // Verify Grok config
    expect((await stat(grokConfigPath)).mode & 0o777).toBe(0o600);
    const grokToml = await readFile(grokConfigPath, "utf8");
    expect(grokToml).toContain("[marketplace]");
    expect(grokToml).toContain("[[marketplace.sources]]");
    expect(grokToml).toContain('name = "official"');
    expect(grokToml).toContain("[mcp_servers.other]");
    expect(grokToml).toContain('Authorization = "Bearer keep-other-token"');
    expect(grokToml).not.toContain("[mcp_servers.projectz]\n");
    expect(grokToml).not.toContain("[mcp_servers.projectz.headers]");
    expect(grokToml).not.toContain("stale-legacy-grok-token");
    expect(grokToml).toContain("[mcp_servers.projectz-triage]");
    expect(grokToml).toContain("[mcp_servers.projectz-triage.headers]");
    expect(grokToml).toContain(`Authorization = "Bearer ${triageToken}"`);
    expect(grokToml).toContain("[mcp_servers.projectz-builder]");
    expect(grokToml).toContain("[mcp_servers.projectz-builder.headers]");
    expect(grokToml).toContain(`Authorization = "Bearer ${builderToken}"`);
    expect(grokToml).toContain("[mcp_servers.projectz-reviewer]");
    expect(grokToml).toContain("[mcp_servers.projectz-reviewer.headers]");
    expect(grokToml).toContain(`Authorization = "Bearer ${reviewerToken}"`);
    expect(grokToml).toContain("enabled = true");

    // Run smoke-mcp against token file (verifies all 3 roles)
    const tokenSmoke = await runHelper(
      ["smoke-mcp", "--slug", "demo-app", "--project-id", "proj_1"],
      sandbox.env
    );
    expect(tokenSmoke.stdout).toContain(
      "actor=demo-app-triage role=triage_agent tool=list_ready_tasks"
    );
    expect(tokenSmoke.stdout).toContain(
      "actor=demo-app-builder role=builder_agent tool=list_ready_tasks"
    );
    expect(tokenSmoke.stdout).toContain(
      "actor=demo-app-reviewer role=reviewer_agent tool=list_review_tasks"
    );
    expect(tokenSmoke.stdout).not.toContain("apm_minted_");

    // Run smoke-mcp across all 3 configured harnesses
    const harnessSmoke = await runHelper(
      ["smoke-mcp", "--slug", "demo-app", "--project-id", "proj_1", "--harness", "all"],
      sandbox.env
    );
    expect(harnessSmoke.stdout).toContain("harness=antigravity server=projectz-triage");
    expect(harnessSmoke.stdout).toContain("harness=claude server=projectz-builder");
    expect(harnessSmoke.stdout).toContain("harness=codex server=projectz-reviewer");
    expect(harnessSmoke.stdout).toContain("harness=grok server=projectz-triage");
    expect(harnessSmoke.stdout).toContain("harness=grok server=projectz-builder");
    expect(harnessSmoke.stdout).toContain("harness=grok server=projectz-reviewer");
    expect(harnessSmoke.stdout).toContain("role=reviewer_agent tool=list_review_tasks");
    expect(harnessSmoke.stdout).not.toContain("apm_minted_");

    // Backwards-compatible single-actor smoke test
    const singleActorSmoke = await runHelper(
      ["smoke-mcp", "--slug", "demo-app", "--actor", "demo-app-reviewer"],
      sandbox.env
    );
    expect(singleActorSmoke.stdout.trim()).toBe(
      `mcp=ok url=${server.baseUrl}/mcp project_id=proj_1 actor=demo-app-reviewer role=reviewer_agent tool=list_review_tasks count=0`
    );
  }, 15_000);

  it("supports custom dotted --server-prefix, --keep-legacy, and wire-tokens", async () => {
    const server = await startMockControlPlane({ sseMcp: false });
    cleanups.push(() => server.close());
    const sandbox = await createSandbox();

    // Register 3 pre-existing actors via mock API
    const roles: Array<{ id: string; role: string; scopes: string[] }> = [
      {
        id: "my-triage",
        role: "triage_agent",
        scopes: ["projects:read", "tasks:read", "tasks:create", "tasks:write"],
      },
      {
        id: "my-builder",
        role: "builder_agent",
        scopes: ["projects:read", "tasks:read", "tasks:claim", "tasks:write"],
      },
      {
        id: "my-reviewer",
        role: "reviewer_agent",
        scopes: ["projects:read", "tasks:read", "reviews:write"],
      },
    ];
    for (const r of roles) {
      const tok = `apm_wire_${r.id}_tok`;
      server.actorsById.set(r.id, { ...r, displayName: r.id, token: tok });
      server.actorsByToken.set(tok, { ...r, displayName: r.id, token: tok });
    }

    const wireRes = await runHelper(
      [
        "wire-tokens",
        "--url",
        server.baseUrl,
        "--slug",
        "my.app",
        "--project-id",
        "proj_2",
        "--repo-id",
        "repo_2",
        "--triage-actor",
        "my-triage",
        "--builder-actor",
        "my-builder",
        "--reviewer-actor",
        "my-reviewer",
      ],
      {
        ...sandbox.env,
        PROJECTZ_TRIAGE_TOKEN: "apm_wire_my-triage_tok",
        PROJECTZ_BUILDER_TOKEN: "apm_wire_my-builder_tok",
        PROJECTZ_REVIEWER_TOKEN: "apm_wire_my-reviewer_tok",
      }
    );
    expect(wireRes.stdout).toContain("repo_id=repo_2");
    expect(wireRes.stdout).not.toContain("apm_wire_");

    await runHelper(
      [
        "configure-mcp",
        "--harness",
        "codex",
        "--slug",
        "my.app",
        "--server-prefix",
        "my.app",
        "--triage-actor",
        "my-triage",
        "--builder-actor",
        "my-builder",
        "--reviewer-actor",
        "my-reviewer",
      ],
      sandbox.env
    );

    const codexToml = await readFile(path.join(sandbox.homeDir, ".codex/config.toml"), "utf8");
    expect(codexToml).toContain('[mcp_servers."my.app-triage"]');
    expect(codexToml).toContain('bearer_token_env_var = "MY_APP_TRIAGE_TOKEN"');
    expect(codexToml).toContain('[mcp_servers."my.app-builder"]');
    expect(codexToml).toContain('bearer_token_env_var = "MY_APP_BUILDER_TOKEN"');
    expect(codexToml).toContain('[mcp_servers."my.app-reviewer"]');
    expect(codexToml).toContain('bearer_token_env_var = "MY_APP_REVIEWER_TOKEN"');

    const smokeRes = await runHelper(
      ["smoke-mcp", "--slug", "my.app", "--harness", "codex", "--server-prefix", "my.app"],
      sandbox.env
    );
    expect(smokeRes.stdout).toContain("harness=codex server=my.app-triage");
    expect(smokeRes.stdout).toContain("harness=codex server=my.app-reviewer");

    // Verify --keep-legacy preserves existing "projectz" entry
    await runHelper(["link-skills", "--harness", "antigravity"], sandbox.env);
    const agyPath = path.join(sandbox.homeDir, ".gemini/config/mcp_config.json");
    await writeFile(
      agyPath,
      JSON.stringify({
        mcpServers: {
          projectz: {
            url: `${server.baseUrl}/mcp`,
            headers: { Authorization: "Bearer legacy-keep-me" },
          },
        },
      }),
      { mode: 0o600 }
    );

    await runHelper(
      [
        "configure-mcp",
        "--harness",
        "antigravity",
        "--slug",
        "my.app",
        "--keep-legacy",
        "--triage-actor",
        "my-triage",
        "--builder-actor",
        "my-builder",
        "--reviewer-actor",
        "my-reviewer",
      ],
      sandbox.env
    );
    const agyCfg = JSON.parse(await readFile(agyPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(agyCfg.mcpServers.projectz).toBeDefined();
    expect(agyCfg.mcpServers["projectz-triage"]).toBeDefined();
  });

  it("rejects duplicate tokens across roles in configure-mcp and smoke-mcp, and detects wrong-role tokens", async () => {
    const server = await startMockControlPlane();
    cleanups.push(() => server.close());
    const sandbox = await createSandbox();

    await runHelper(
      ["provision-actors", "--url", server.baseUrl, "--slug", "dup-app", "--project-id", "proj_3"],
      {
        ...sandbox.env,
        PM_ADMIN_TOKEN: "apm_admin_secret_token_001",
      }
    );

    // Duplicate token across roles in wire-tokens -> configure-mcp rejects
    const wireSharedRes = await runHelper(
      ["wire-tokens", "--url", server.baseUrl, "--slug", "shared-app", "--project-id", "proj_3"],
      {
        ...sandbox.env,
        PROJECTZ_TRIAGE_TOKEN: "apm_same_token",
        PROJECTZ_BUILDER_TOKEN: "apm_same_token",
        PROJECTZ_REVIEWER_TOKEN: "apm_other_token",
      }
    );
    expect(wireSharedRes.stdout).toContain(
      "actor=shared-app-triage role=triage_agent status=wired"
    );

    const cfgDupFail = await runHelperExpectFail(
      ["configure-mcp", "--harness", "antigravity", "--slug", "shared-app"],
      sandbox.env
    );
    expect(cfgDupFail.stderr).toContain("share the same Bearer token");

    // Configure valid harness, then swap builder and reviewer tokens to verify smoke-mcp catches role mismatch
    await runHelper(
      ["configure-mcp", "--harness", "antigravity", "--slug", "dup-app"],
      sandbox.env
    );
    const agyPath = path.join(sandbox.homeDir, ".gemini/config/mcp_config.json");
    const agyCfg = JSON.parse(await readFile(agyPath, "utf8")) as {
      mcpServers: Record<string, { url: string; headers: { Authorization: string } }>;
    };
    const builderHeader = agyCfg.mcpServers["projectz-builder"]?.headers.Authorization ?? "";
    const reviewerHeader = agyCfg.mcpServers["projectz-reviewer"]?.headers.Authorization ?? "";
    agyCfg.mcpServers["projectz-builder"] = {
      url: `${server.baseUrl}/mcp`,
      headers: { Authorization: reviewerHeader },
    };
    agyCfg.mcpServers["projectz-reviewer"] = {
      url: `${server.baseUrl}/mcp`,
      headers: { Authorization: builderHeader },
    };
    await writeFile(agyPath, JSON.stringify(agyCfg, null, 2));

    const roleMismatchFail = await runHelperExpectFail(
      ["smoke-mcp", "--slug", "dup-app", "--project-id", "proj_3", "--harness", "antigravity"],
      sandbox.env
    );
    expect(roleMismatchFail.stderr).toContain('expected "builder_agent"');

    // Duplicate token inside harness config fails smoke-mcp
    agyCfg.mcpServers["projectz-builder"] = {
      url: `${server.baseUrl}/mcp`,
      headers: { Authorization: builderHeader },
    };
    agyCfg.mcpServers["projectz-reviewer"] = {
      url: `${server.baseUrl}/mcp`,
      headers: { Authorization: builderHeader },
    };
    await writeFile(agyPath, JSON.stringify(agyCfg, null, 2));

    const harnessDupFail = await runHelperExpectFail(
      ["smoke-mcp", "--slug", "dup-app", "--project-id", "proj_3", "--harness", "antigravity"],
      sandbox.env
    );
    expect(harnessDupFail.stderr).toContain("share the same Bearer token");
  });

  it("supports --dev-bypass in smoke-mcp against DEV_BYPASS_AUTH=true server", async () => {
    const server = await startMockControlPlane({ devMode: true });
    cleanups.push(() => server.close());
    const sandbox = await createSandbox();

    const res = await runHelper(
      ["smoke-mcp", "--url", server.baseUrl, "--project-id", "proj_dev", "--dev-bypass"],
      sandbox.env
    );
    expect(res.stdout.trim()).toBe(
      `mcp=ok url=${server.baseUrl}/mcp project_id=proj_dev actor=dev-bypass role=dev_bypass tool=list_ready_tasks count=0`
    );
  });

  it("runs show-config (text and --json) with zero args from a nested repo subdirectory without printing tokens", async () => {
    const sandbox = await createSandbox();
    const repoRoot = path.join(path.dirname(sandbox.homeDir), "repo");
    const subDir = path.join(repoRoot, "packages/web/src");
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(repoRoot, ".agent"), { recursive: true });
    await mkdir(subDir, { recursive: true });
    await mkdir(sandbox.configDir, { recursive: true });

    const secretTriage = "apm_secret_show_triage";
    const secretBuilder = "apm_secret_show_builder";
    const secretReviewer = "apm_secret_show_reviewer";

    await writeFile(
      path.join(repoRoot, ".agent/orchestrate.md"),
      [
        "- Projectz URL: `https://show.example.com`",
        "- Projectz project ID: `proj_show_1`",
        "- Projectz project key: `SHOW`",
        "- Projectz slug: `show-app`",
        "- Default branch: `main`",
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      path.join(repoRoot, ".agent/projectz.json"),
      JSON.stringify({ baseBranch: "develop" }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(sandbox.configDir, "show-app-tokens.json"),
      JSON.stringify(
        {
          baseUrl: "https://show.example.com",
          projectId: "proj_show_1",
          actors: {
            "show-app-triage": { role: "triage_agent", token: secretTriage },
            "show-app-builder": { role: "builder_agent", token: secretBuilder },
            "show-app-reviewer": { role: "reviewer_agent", token: secretReviewer },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const textRes = await runHelper(["show-config"], sandbox.env, { cwd: subDir });
    expect(textRes.stdout).toContain("url=https://show.example.com");
    expect(textRes.stdout).toContain("project_id=proj_show_1");
    expect(textRes.stdout).toContain("project_key=SHOW");
    expect(textRes.stdout).toContain("slug=show-app");
    expect(textRes.stdout).toContain("has_triage_token=true");
    expect(textRes.stdout).toContain("has_builder_token=true");
    expect(textRes.stdout).toContain("has_reviewer_token=true");
    expect(textRes.stdout).toContain(
      `orchestrate_md=${path.join(repoRoot, ".agent/orchestrate.md")}`
    );
    expect(textRes.stdout).toContain(`project_json=${path.join(repoRoot, ".agent/projectz.json")}`);
    expect(textRes.stdout).not.toContain(secretTriage);
    expect(textRes.stdout).not.toContain(secretBuilder);
    expect(textRes.stdout).not.toContain(secretReviewer);

    const jsonRes = await runHelper(["show-config", "--json"], sandbox.env, { cwd: subDir });
    const ShowJsonSchema = z.object({
      url: z.string(),
      projectId: z.string(),
      projectKey: z.string(),
      slug: z.string(),
      hasTriageToken: z.boolean(),
      hasBuilderToken: z.boolean(),
      hasReviewerToken: z.boolean(),
      baseBranch: z.string(),
      repoDir: z.string(),
      sources: z.object({
        projectJsonPath: z.string(),
        orchestratePath: z.string(),
      }),
    });
    const parsed = ShowJsonSchema.parse(JSON.parse(jsonRes.stdout));
    expect(parsed.url).toBe("https://show.example.com");
    expect(parsed.projectId).toBe("proj_show_1");
    expect(parsed.projectKey).toBe("SHOW");
    expect(parsed.slug).toBe("show-app");
    expect(parsed.hasTriageToken).toBe(true);
    expect(parsed.hasBuilderToken).toBe(true);
    expect(parsed.hasReviewerToken).toBe(true);
    expect(parsed.baseBranch).toBe("develop");
    expect(parsed.repoDir).toBe(repoRoot);
    expect(parsed.sources.orchestratePath).toBe(path.join(repoRoot, ".agent/orchestrate.md"));
    expect(parsed.sources.projectJsonPath).toBe(path.join(repoRoot, ".agent/projectz.json"));
    expect(jsonRes.stdout).not.toContain(secretTriage);
    expect(jsonRes.stdout).not.toContain(secretBuilder);
    expect(jsonRes.stdout).not.toContain(secretReviewer);
  });

  it("provisions actors with zero CLI args using .agent/orchestrate.md + admin-token.json and rejects origin mismatch", async () => {
    const server = await startMockControlPlane();
    cleanups.push(() => server.close());
    const sandbox = await createSandbox();
    const repoRoot = path.join(path.dirname(sandbox.homeDir), "prov-repo");
    const subDir = path.join(repoRoot, "apps/api");
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(repoRoot, ".agent"), { recursive: true });
    await mkdir(subDir, { recursive: true });
    await mkdir(sandbox.configDir, { recursive: true });

    await writeFile(
      path.join(repoRoot, ".agent/orchestrate.md"),
      [
        `- Projectz URL: \`${server.baseUrl}\``,
        "- Projectz project ID: `proj_prov_zero`",
        "- Projectz project key: `ZeroApp`",
      ].join("\n"),
      "utf8"
    );

    const adminTokenJsonPath = path.join(sandbox.configDir, "admin-token.json");
    await writeFile(
      adminTokenJsonPath,
      JSON.stringify(
        {
          baseUrl: "https://wrong-origin.example",
          token: "apm_admin_secret_token_001",
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    const mismatchFail = await runHelperExpectFail(["provision-actors"], sandbox.env, {
      cwd: subDir,
    });
    expect(mismatchFail.stderr).toContain("does not match target URL");

    await writeFile(
      adminTokenJsonPath,
      JSON.stringify(
        {
          baseUrl: server.baseUrl,
          token: "apm_admin_secret_token_001",
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    const provRes = await runHelper(["provision-actors"], sandbox.env, { cwd: subDir });
    expect(provRes.stdout).toContain("actor=zeroapp-triage role=triage_agent status=created");
    expect(provRes.stdout).toContain("actor=zeroapp-builder role=builder_agent status=created");
    expect(provRes.stdout).toContain("actor=zeroapp-reviewer role=reviewer_agent status=created");
    expect(provRes.stdout).not.toContain("apm_minted_");
    expect(existsSync(path.join(sandbox.configDir, "zeroapp-tokens.json"))).toBe(true);
  });

  it("runs check, wire-tokens, link-skills, configure-mcp, and smoke-mcp with zero required flags from a nested repo subdirectory", async () => {
    const server = await startMockControlPlane({ sseMcp: true });
    cleanups.push(() => server.close());
    const sandbox = await createSandbox();
    const repoRoot = path.join(path.dirname(sandbox.homeDir), "zero-cli-repo");
    const subDir = path.join(repoRoot, "packages/worker/src");
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(repoRoot, ".agent"), { recursive: true });
    await mkdir(subDir, { recursive: true });
    await mkdir(sandbox.configDir, { recursive: true });

    await writeFile(
      path.join(repoRoot, ".agent/orchestrate.md"),
      [
        `- Projectz URL: \`${server.baseUrl}\``,
        "- Projectz project ID: `proj_zero_flow`",
        "- Projectz project key: `ZERO`",
        "- Projectz slug: `zero-app`",
      ].join("\n"),
      "utf8"
    );

    const roles: Array<{ id: string; role: string; scopes: string[]; token: string }> = [
      {
        id: "zero-app-triage",
        role: "triage_agent",
        scopes: ["projects:read", "tasks:read", "tasks:create", "tasks:write"],
        token: "apm_zero_triage_tok",
      },
      {
        id: "zero-app-builder",
        role: "builder_agent",
        scopes: ["projects:read", "tasks:read", "tasks:claim", "tasks:write"],
        token: "apm_zero_builder_tok",
      },
      {
        id: "zero-app-reviewer",
        role: "reviewer_agent",
        scopes: ["projects:read", "tasks:read", "reviews:write"],
        token: "apm_zero_reviewer_tok",
      },
    ];
    for (const r of roles) {
      server.actorsById.set(r.id, { ...r, displayName: r.id });
      server.actorsByToken.set(r.token, { ...r, displayName: r.id });
    }

    const checkRes = await runHelper(["check"], sandbox.env, { cwd: subDir });
    expect(checkRes.stdout.trim()).toBe("health=ok service=agent-pm-control-plane devMode=false");

    const wireRes = await runHelper(
      ["wire-tokens"],
      {
        ...sandbox.env,
        PROJECTZ_TRIAGE_TOKEN: "apm_zero_triage_tok",
        PROJECTZ_BUILDER_TOKEN: "apm_zero_builder_tok",
        PROJECTZ_REVIEWER_TOKEN: "apm_zero_reviewer_tok",
      },
      { cwd: subDir }
    );
    expect(wireRes.stdout).toContain("actor=zero-app-triage role=triage_agent status=wired");
    expect(wireRes.stdout).toContain("actor=zero-app-builder role=builder_agent status=wired");
    expect(wireRes.stdout).toContain("actor=zero-app-reviewer role=reviewer_agent status=wired");
    expect(existsSync(path.join(sandbox.configDir, "zero-app-tokens.json"))).toBe(true);

    // Without configured harness, link-skills defaults to all harnesses
    const linkAllRes = await runHelper(["link-skills"], sandbox.env, { cwd: subDir });
    expect(linkAllRes.stdout).toContain("harness=antigravity");
    expect(linkAllRes.stdout).toContain("harness=claude");
    expect(linkAllRes.stdout).toContain("harness=codex");
    expect(linkAllRes.stdout).toContain("harness=grok");

    // With configured harness in .projectz.json, link-skills honors it
    const configuredRepo = path.join(path.dirname(sandbox.homeDir), "configured-harness-repo");
    const configuredSub = path.join(configuredRepo, "nested");
    await mkdir(path.join(configuredRepo, ".git"), { recursive: true });
    await mkdir(configuredSub, { recursive: true });
    await writeFile(
      path.join(configuredRepo, ".projectz.json"),
      JSON.stringify({ harness: "claude" }, null, 2),
      "utf8"
    );
    const linkClaudeRes = await runHelper(["link-skills"], sandbox.env, { cwd: configuredSub });
    expect(linkClaudeRes.stdout).toContain("harness=claude");
    expect(linkClaudeRes.stdout).not.toContain("harness=antigravity");
    expect(linkClaudeRes.stdout).not.toContain("harness=codex");

    // configure-mcp defaults --harness all and discovers zero-app-tokens.json
    const cfgRes = await runHelper(["configure-mcp"], sandbox.env, { cwd: subDir });
    expect(cfgRes.stdout).toContain("harness=antigravity");
    expect(cfgRes.stdout).toContain("harness=claude");
    expect(cfgRes.stdout).toContain("harness=codex");
    expect(cfgRes.stdout).toContain("harness=grok");
    expect(cfgRes.stdout).toContain("actor=zero-app-builder");

    // smoke-mcp resolves projectId and token file with zero flags
    const smokeRes = await runHelper(["smoke-mcp"], sandbox.env, { cwd: subDir });
    expect(smokeRes.stdout).toContain(
      "actor=zero-app-triage role=triage_agent tool=list_ready_tasks"
    );
    expect(smokeRes.stdout).toContain(
      "actor=zero-app-builder role=builder_agent tool=list_ready_tasks"
    );
    expect(smokeRes.stdout).toContain(
      "actor=zero-app-reviewer role=reviewer_agent tool=list_review_tasks"
    );
  });

  it("fails onboard-helper.sh show-config with security error when plaintext token is in .projectz.json", async () => {
    const sandbox = await createSandbox();
    const repoRoot = path.join(path.dirname(sandbox.homeDir), "bad-repo");
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await writeFile(
      path.join(repoRoot, ".projectz.json"),
      JSON.stringify(
        {
          url: "https://bad.example.com",
          projectId: "proj_bad",
          token: "plaintext_should_fail",
        },
        null,
        2
      ),
      "utf8"
    );

    const failRes = await runHelperExpectFail(["show-config"], sandbox.env, { cwd: repoRoot });
    expect(failRes.stderr).toContain('Plaintext "token" is not allowed in repository config');
  });

  it("supports grok link-skills, configure-mcp (dotted prefix, enabled/header preservation, inline migration, legacy keep), smoke-mcp (subtable + inline + duplicate rejection), and show-config runtime fields", { timeout: 20_000 }, async () => {
    const server = await startMockControlPlane({ sseMcp: true });
    cleanups.push(() => server.close());
    const sandbox = await createSandbox();

    // link-skills --harness grok only touches ~/.grok/skills
    const linkRes = await runHelper(["link-skills", "--harness", "grok"], sandbox.env);
    expect(linkRes.stdout).toContain("harness=grok");
    expect(linkRes.stdout).not.toContain("harness=claude");
    expect(existsSync(path.join(sandbox.homeDir, ".grok/skills/projectz-builder/SKILL.md"))).toBe(
      true
    );
    expect(existsSync(path.join(sandbox.homeDir, ".claude/skills"))).toBe(false);

    const roles: Array<{ id: string; role: string; scopes: string[]; token: string }> = [
      {
        id: "my-triage",
        role: "triage_agent",
        scopes: ["projects:read", "tasks:read", "tasks:create", "tasks:write"],
        token: "apm_grok_triage_secret",
      },
      {
        id: "my-builder",
        role: "builder_agent",
        scopes: ["projects:read", "tasks:read", "tasks:claim", "tasks:write"],
        token: "apm_grok_builder_secret",
      },
      {
        id: "my-reviewer",
        role: "reviewer_agent",
        scopes: ["projects:read", "tasks:read", "reviews:write"],
        token: "apm_grok_reviewer_secret",
      },
    ];
    for (const r of roles) {
      server.actorsById.set(r.id, { ...r, displayName: r.id });
      server.actorsByToken.set(r.token, { ...r, displayName: r.id });
    }

    await runHelper(
      [
        "wire-tokens",
        "--url",
        server.baseUrl,
        "--slug",
        "my.app",
        "--project-id",
        "proj_grok",
        "--triage-actor",
        "my-triage",
        "--builder-actor",
        "my-builder",
        "--reviewer-actor",
        "my-reviewer",
      ],
      {
        ...sandbox.env,
        PROJECTZ_TRIAGE_TOKEN: "apm_grok_triage_secret",
        PROJECTZ_BUILDER_TOKEN: "apm_grok_builder_secret",
        PROJECTZ_REVIEWER_TOKEN: "apm_grok_reviewer_secret",
      }
    );

    const grokConfigPath = path.join(sandbox.homeDir, ".grok/config.toml");
    await mkdir(path.dirname(grokConfigPath), { recursive: true });
    await writeFile(
      grokConfigPath,
      [
        "[marketplace]",
        "enabled = true",
        "",
        "[[marketplace.sources]]",
        'name = "community"',
        "",
        '[mcp_servers."my.app-builder"]',
        'url = "https://stale.example/mcp"',
        "enabled = false",
        'headers = { Authorization = "Bearer stale-inline", "X-Inline-Keep" = "inline-val" }',
        "",
        '[mcp_servers."my.app-builder".headers]',
        'Authorization = "Bearer stale-table"',
        '"X-Table-Keep" = "table-val"',
        "",
        "[mcp_servers.projectz]",
        `url = "${server.baseUrl}/mcp"`,
        "enabled = true",
        "",
        "[mcp_servers.projectz.headers]",
        'Authorization = "Bearer keep-legacy-tok"',
        "",
      ].join("\n")
    );

    const cfgRes = await runHelper(
      [
        "configure-mcp",
        "--harness",
        "grok",
        "--slug",
        "my.app",
        "--server-prefix",
        "my.app",
        "--triage-actor",
        "my-triage",
        "--builder-actor",
        "my-builder",
        "--reviewer-actor",
        "my-reviewer",
      ],
      sandbox.env
    );
    expect(cfgRes.stdout).toContain("harness=grok");
    expect(cfgRes.stdout).not.toContain("apm_grok_");
    expect(cfgRes.stderr).not.toContain("apm_grok_");
    expect((await stat(grokConfigPath)).mode & 0o777).toBe(0o600);

    const grokToml = await readFile(grokConfigPath, "utf8");
    expect(grokToml).toContain('[mcp_servers."my.app-triage"]');
    expect(grokToml).toContain('[mcp_servers."my.app-triage".headers]');
    expect(grokToml).toContain('[mcp_servers."my.app-builder"]');
    expect(grokToml).toContain("enabled = false");
    expect(grokToml).not.toContain("headers = {");
    expect(grokToml).not.toContain("stale-inline");
    expect(grokToml).not.toContain("stale-table");
    expect(grokToml).toContain('X-Inline-Keep = "inline-val"');
    expect(grokToml).toContain('"X-Table-Keep" = "table-val"');
    expect(grokToml).toContain('Authorization = "Bearer apm_grok_builder_secret"');
    expect(grokToml).toContain('[mcp_servers."my.app-reviewer"]');
    expect(grokToml).toContain('[mcp_servers."my.app-reviewer".headers]');
    // Non-projectz prefix does not delete [mcp_servers.projectz]
    expect(grokToml).toContain("[mcp_servers.projectz]");
    expect(grokToml).toContain('Authorization = "Bearer keep-legacy-tok"');

    // smoke-mcp passes against subtable headers with dotted prefix
    const smokeSubtable = await runHelper(
      ["smoke-mcp", "--slug", "my.app", "--harness", "grok", "--server-prefix", "my.app"],
      sandbox.env
    );
    expect(smokeSubtable.stdout).toContain("harness=grok server=my.app-triage");
    expect(smokeSubtable.stdout).toContain("harness=grok server=my.app-builder");
    expect(smokeSubtable.stdout).toContain("harness=grok server=my.app-reviewer");
    expect(smokeSubtable.stdout).not.toContain("apm_grok_");

    // smoke-mcp passes against inline headers = { Authorization = "Bearer ..." }
    await writeFile(
      grokConfigPath,
      [
        '[mcp_servers."my.app-triage"]',
        `url = "${server.baseUrl}/mcp"`,
        'headers = { Authorization = "Bearer apm_grok_triage_secret" }',
        "",
        '[mcp_servers."my.app-builder"]',
        `url = "${server.baseUrl}/mcp"`,
        'headers = { authorization = "Bearer apm_grok_builder_secret", "X-Other" = "1" }',
        "",
        '[mcp_servers."my.app-reviewer"]',
        `url = "${server.baseUrl}/mcp"`,
        'headers = { Authorization = "Bearer apm_grok_reviewer_secret" }',
        "",
      ].join("\n"),
      { mode: 0o600 }
    );
    const smokeInline = await runHelper(
      ["smoke-mcp", "--slug", "my.app", "--harness", "grok", "--server-prefix", "my.app"],
      sandbox.env
    );
    expect(smokeInline.stdout).toContain("harness=grok server=my.app-triage");
    expect(smokeInline.stdout).toContain("harness=grok server=my.app-builder");
    expect(smokeInline.stdout).toContain("harness=grok server=my.app-reviewer");

    // smoke-mcp rejects duplicate tokens in grok config
    await writeFile(
      grokConfigPath,
      [
        "[mcp_servers.projectz-triage]",
        `url = "${server.baseUrl}/mcp"`,
        'headers = { Authorization = "Bearer apm_grok_builder_secret" }',
        "",
        "[mcp_servers.projectz-builder]",
        `url = "${server.baseUrl}/mcp"`,
        "",
        "[mcp_servers.projectz-builder.headers]",
        'Authorization = "Bearer apm_grok_builder_secret"',
        "",
        "[mcp_servers.projectz-reviewer]",
        `url = "${server.baseUrl}/mcp"`,
        'headers = { Authorization = "Bearer apm_grok_reviewer_secret" }',
        "",
      ].join("\n"),
      { mode: 0o600 }
    );
    const dupFail = await runHelperExpectFail(
      ["smoke-mcp", "--slug", "my.app", "--harness", "grok"],
      sandbox.env
    );
    expect(dupFail.stderr).toContain("share the same Bearer token");

    // show-config emits runtime fields in text and --json output
    const rtRepo = path.join(path.dirname(sandbox.homeDir), "rt-repo");
    await mkdir(path.join(rtRepo, ".git"), { recursive: true });
    await writeFile(
      path.join(rtRepo, ".projectz.json"),
      JSON.stringify(
        {
          harness: "grok",
          runtime: "grok",
          builder: { runtime: "codex" },
          reviewer: { runtime: "claude" },
          triage: { runtime: "agy" },
        },
        null,
        2
      ),
      "utf8"
    );
    const showText = await runHelper(["show-config"], sandbox.env, { cwd: rtRepo });
    expect(showText.stdout).toContain("harness=grok");
    expect(showText.stdout).toContain("runtime=grok");
    expect(showText.stdout).toContain("builder_runtime=codex");
    expect(showText.stdout).toContain("reviewer_runtime=claude");
    expect(showText.stdout).toContain("triage_runtime=agy");

    const showJson = JSON.parse(
      (await runHelper(["show-config", "--json"], sandbox.env, { cwd: rtRepo })).stdout
    ) as Record<string, unknown>;
    expect(showJson.runtime).toBe("grok");
    expect(showJson.builderRuntime).toBe("codex");
    expect(showJson.reviewerRuntime).toBe("claude");
    expect(showJson.triageRuntime).toBe("agy");
  });

  it("warns on stderr when the local CLI is behind and stays quiet otherwise", async () => {
    const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      version: string;
    };
    const localVersion = `v${pkg.version}`;
    const sandbox = await createSandbox();
    const behind = await startMockControlPlane({ healthVersion: "v1.0.0" });
    cleanups.push(() => behind.close());
    const behindRes = await runHelper(["check", "--url", behind.baseUrl], sandbox.env);
    expect(behindRes.stdout.trim()).toBe(
      "health=ok service=agent-pm-control-plane devMode=false version=v1.0.0"
    );
    expect(behindRes.stderr).toContain(
      `Warning: local CLI ${localVersion} is behind control plane v1.0.0. Upgrade projectz-worker, projectz-builder, projectz-reviewer, projectz-triage, and projectz-onboard together.`
    );

    const same = await startMockControlPlane({ healthVersion: localVersion });
    cleanups.push(() => same.close());
    const sameRes = await runHelper(["check", "--url", same.baseUrl], sandbox.env);
    expect(sameRes.stdout.trim()).toBe(
      `health=ok service=agent-pm-control-plane devMode=false version=${localVersion}`
    );
    expect(sameRes.stderr).not.toContain("Warning:");

    const legacy = await startMockControlPlane();
    cleanups.push(() => legacy.close());
    const legacyRes = await runHelper(["check", "--url", legacy.baseUrl], sandbox.env);
    expect(legacyRes.stdout.trim()).toBe("health=ok service=agent-pm-control-plane devMode=false");
    expect(legacyRes.stderr).not.toContain("Warning:");

    const down = await startMockControlPlane({ healthStatus: 503 });
    cleanups.push(() => down.close());
    const downRes = await runHelperExpectFail(["check", "--url", down.baseUrl], sandbox.env);
    expect(downRes.stderr).toContain("HTTP 503");
    expect(downRes.stderr).not.toContain("Warning:");
    expect(downRes.stdout).not.toContain("version=");
  });
});
