import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DEVICE_AUTH_MAX_EXPIRES_IN_SECONDS } from "../../src/domain/device-auth";
import { HttpUrlSchema } from "../../src/domain/schemas";
import {
  DEFAULT_REVIEW_FOCUS,
  WorkerAgentRuntimeSchema,
  type WorkerClientRole,
  WorkerClientRoleSchema,
} from "../../src/domain/worker-protocol";
import {
  deriveDefaultSlug,
  DEFAULT_PENDING_AUTH_FILENAME,
  loadPendingDeviceAuth,
} from "./device-auth";
import {
  type ResolveProjectzConfigCliOverrides,
  resolveConfigDir,
  resolveProjectzConfig,
} from "./project-config";

export const CLIENT_ID_REGEX = /^[a-zA-Z0-9._:-]{2,80}$/;

export const WorkerClaimModeSchema = z.enum(["client", "agent"]);
export type WorkerClaimMode = z.infer<typeof WorkerClaimModeSchema>;

export function buildDefaultClientId(
  hostname: string,
  pid: number,
  role: WorkerClientRole = "builder"
): string {
  const safeHost = hostname.replace(/[^a-zA-Z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "") || "host";
  const prefix = role === "pm" ? "pm" : role === "reviewer" ? "rev" : "wrk";
  const raw = `${prefix}-${safeHost}-${pid}`;
  return raw.slice(0, 80);
}

export interface DetectSkillPathOptions {
  env?: Record<string, string | undefined>;
  entryPath?: string;
}

export function detectSkillPath(
  repoDir: string,
  skill: string,
  options?: DetectSkillPathOptions
): string | undefined {
  const bySkill = path.join(repoDir, "skills", skill, "SKILL.md");
  if (existsSync(bySkill)) {
    return bySkill;
  }

  const candidateEntry = options?.entryPath ?? fileURLToPath(import.meta.url);
  let cliDir: string;
  try {
    cliDir = path.dirname(realpathSync(candidateEntry));
  } catch {
    cliDir = path.dirname(path.resolve(candidateEntry));
  }
  const siblingSkill = path.resolve(cliDir, "..", "skills", skill, "SKILL.md");
  if (existsSync(siblingSkill)) {
    return siblingSkill;
  }

  const activeEnv = options?.env ?? process.env;
  const envInstallDir = nonEmpty(activeEnv.PROJECTZ_INSTALL_DIR);
  const homeDir =
    nonEmpty(activeEnv.HOME) ?? (options?.env === undefined ? os.homedir() : undefined);
  const installDir =
    envInstallDir ?? (homeDir ? path.join(homeDir, ".local", "share", "projectz") : undefined);
  if (installDir) {
    const installedSkill = path.join(path.resolve(installDir), "skills", skill, "SKILL.md");
    if (existsSync(installedSkill)) {
      return installedSkill;
    }
  }

  return undefined;
}

export const WorkerClientConfigSchema = z
  .object({
    url: HttpUrlSchema.transform((val) => val.replace(/\/+$/, "")),
    project: z.string().trim().min(1, "Project ID or key is required"),
    token: z.string().trim().min(1).optional(),
    devActorId: z.string().trim().min(1).optional(),
    clientId: z
      .string()
      .trim()
      .regex(CLIENT_ID_REGEX, "clientId must match /^[a-zA-Z0-9._:-]{2,80}$/")
      .optional(),
    name: z.string().trim().min(1).max(120).optional(),
    hostname: z.string().trim().min(1).max(120).optional(),
    lane: z.string().trim().min(1).max(80).optional(),
    role: WorkerClientRoleSchema.default("builder"),
    reviewFocus: z.string().trim().min(1).max(60).default(DEFAULT_REVIEW_FOCUS),
    isAdvisory: z.boolean().default(false),
    baseBranch: z.string().trim().min(1).max(120).optional(),
    runtime: WorkerAgentRuntimeSchema.default("agy"),
    agentBin: z.string().trim().min(1).optional(),
    agentArgs: z.array(z.string()).default([]),
    customCmd: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    effort: z.string().trim().min(1).optional(),
    skill: z.string().trim().min(1).optional(),
    skillPath: z.string().trim().min(1).optional(),
    mcpServer: z.string().trim().min(1).max(120).optional(),
    repoDir: z
      .string()
      .trim()
      .min(1)
      .default(process.cwd())
      .transform((dir) => path.resolve(dir)),
    worktreeDir: z
      .string()
      .trim()
      .min(1)
      .transform((dir) => path.resolve(dir))
      .optional(),
    maxConcurrency: z.number().int().min(1).max(16).default(1),
    claimMode: WorkerClaimModeSchema.default("client"),
    leaseTtlSeconds: z.number().int().min(30).max(3600).default(900),
    pollFallbackMs: z.number().int().min(0).default(30_000),
    once: z.boolean().default(false),
    dryRun: z.boolean().default(false),
    help: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    if (value.runtime === "custom" && !value.customCmd && !value.dryRun) {
      ctx.addIssue({
        code: "custom",
        path: ["customCmd"],
        message: "--custom-cmd is required when --runtime is 'custom'",
      });
    }
  })
  .transform((value) => {
    const resolvedSkill =
      value.skill ??
      (value.role === "pm"
        ? "projectz-pm"
        : value.role === "reviewer"
          ? "projectz-review-gate"
          : "projectz-worker");
    const resolvedMcpServer =
      value.mcpServer ??
      (value.role === "pm"
        ? "projectz-triage"
        : value.role === "reviewer"
          ? "projectz-reviewer"
          : "projectz-builder");
    const resolvedHostname = value.hostname ?? (os.hostname().trim() || "localhost");
    const resolvedName = value.name ?? resolvedHostname;
    const resolvedClientId =
      value.clientId ?? buildDefaultClientId(resolvedHostname, process.pid, value.role);
    const resolvedSkillPath = value.skillPath
      ? path.resolve(value.skillPath)
      : detectSkillPath(value.repoDir, resolvedSkill);

    return {
      ...value,
      skill: resolvedSkill,
      mcpServer: resolvedMcpServer,
      hostname: resolvedHostname,
      name: resolvedName,
      clientId: resolvedClientId,
      skillPath: resolvedSkillPath,
    };
  });

export type WorkerClientConfig = z.output<typeof WorkerClientConfigSchema>;

export type ParsedWorkerCliResult =
  | { help: true; usage: string }
  | { help: false; config: WorkerClientConfig };

export const WorkerSetupConfigSchema = z
  .object({
    url: HttpUrlSchema.transform((val) => val.replace(/\/+$/, "")).optional(),
    project: z.string().trim().min(1).optional(),
    slug: z.string().trim().min(1).optional(),
    configDir: z.string().trim().min(1),
    role: WorkerClientRoleSchema.default("builder"),
    name: z.string().trim().min(1).max(120).optional(),
    hostname: z.string().trim().min(1).max(120).optional(),
    lane: z.string().trim().min(1).max(80).optional(),
    runtime: WorkerAgentRuntimeSchema.default("agy"),
    reviewFocus: z.string().trim().min(1).max(60).optional(),
    isAdvisory: z.boolean().default(false),
    expiresIn: z.number().int().min(60).max(DEVICE_AUTH_MAX_EXPIRES_IN_SECONDS).optional(),
    newKey: z.boolean().default(false),
    noQr: z.boolean().default(false),
    noWait: z.boolean().default(false),
    resume: z.boolean().default(false),
    connect: z.boolean().default(false),
    help: z.boolean().default(false),
    repoDir: z
      .string()
      .trim()
      .min(1)
      .default(process.cwd())
      .transform((dir) => path.resolve(dir)),
  })
  .superRefine((value, ctx) => {
    if (!value.resume && !value.url) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: "--url is required unless --resume is specified",
      });
    }
    if (value.noWait && value.connect) {
      ctx.addIssue({
        code: "custom",
        path: ["connect"],
        message: "--connect cannot be combined with --no-wait",
      });
    }
  })
  .transform((value) => {
    const resolvedHostname = value.hostname ?? (os.hostname().trim() || "localhost");
    const resolvedName = value.name ?? resolvedHostname;
    const resolvedSlug = deriveDefaultSlug({
      slug: value.slug,
      project: value.project,
      url: value.url ?? "",
      hostname: resolvedHostname,
    });
    return {
      ...value,
      hostname: resolvedHostname,
      name: resolvedName,
      slug: resolvedSlug,
    };
  });

export type WorkerSetupConfig = z.output<typeof WorkerSetupConfigSchema>;

export type ParsedWorkerSetupResult =
  | { help: true; usage: string }
  | { help: false; config: WorkerSetupConfig };

export interface ParseWorkerCliOptions {
  cwd?: string;
  configDir?: string;
}

export function formatUsage(): string {
  return [
    "Usage: projectz-worker [options]",
    "       projectz-worker setup [options]",
    "       projectz-reviewer [options]",
    "       projectz-reviewer setup [options]",
    "       projectz-pm [options]",
    "       projectz-pm setup [options]",
    "",
    "Setup subcommand (device authorization):",
    "  projectz-worker setup --url <url> [--project <idOrKey>] [--slug <slug>]",
    "  --new-key                  Generate a new Ed25519 device keypair",
    "  --no-qr                    Do not print the terminal QR code",
    "  --no-wait                  Print URL/code, save pending session, and exit",
    "  --resume                   Resume polling the saved pending session",
    "  --connect                  Start the worker immediately after approval",
    "  --expires-in <seconds>     Requested enrollment TTL (60..1800)",
    "",
    "Options:",
    "  --url <url>                Control plane base URL (env: PROJECTZ_URL)",
    "  --project <idOrKey>        Project ID or key (env: PROJECTZ_PROJECT)",
    "  --slug <slug>              Config slug for ~/.config/projectz/<slug>-tokens.json (env: PROJECTZ_SLUG)",
    "  --token-file <path>        Path to projectz tokens JSON file (env: PROJECTZ_TOKEN_FILE)",
    "  --config-dir <dir>         Override config directory (default: ~/.config/projectz, env: PROJECTZ_CONFIG_DIR)",
    "  --actor <id>               Select actor ID from token file (env: PROJECTZ_ACTOR)",
    "  --token <token>            Bearer auth token (env: PROJECTZ_TOKEN)",
    "  --dev-actor-id <actorId>   Dev bypass actor header (env: PROJECTZ_DEV_ACTOR_ID)",
    "  --client-id <id>           Worker client ID (env: PROJECTZ_CLIENT_ID)",
    "  --name <name>              Worker display name (default: hostname)",
    "  --hostname <host>          Reported hostname (default: os.hostname())",
    "  --lane <lane>              Optional lane filter (env: PROJECTZ_LANE)",
    "  --role <role>              Worker role: builder|reviewer|pm (default: builder, env: PROJECTZ_ROLE)",
    "  --focus <name>             Review focus filter (default: code, env: PROJECTZ_REVIEW_FOCUS)",
    "  --advisory                 Mark reviewer verdicts as advisory (env: PROJECTZ_REVIEW_ADVISORY)",
    "  --base-branch <name>       Default base branch for review diffs (env: PROJECTZ_BASE_BRANCH)",
    "  --runtime <name>           Agent runtime: agy|claude|codex|custom (default: agy; codex defaults to --full-auto unless overridden via --agent-arg)",
    "  --agent-bin <path>         Override agent binary path (env: PROJECTZ_AGENT_BIN)",
    "  --agent-arg <arg>          Extra agent CLI arg (repeatable)",
    "  --custom-cmd <cmd>         Custom command template for --runtime custom",
    "  --model <model>            Model name passed to agent runtime (env: PROJECTZ_MODEL)",
    "  --effort <effort>          Effort level (agy only; ignored with warning on other runtimes; env: PROJECTZ_EFFORT)",
    "  --skill <name>             Skill slash command (default: projectz-worker, projectz-review-gate, or projectz-pm)",
    "  --skill-path <path>        Explicit path to SKILL.md",
    "  --mcp-server <name>        Role MCP server name (default: projectz-builder, projectz-reviewer, or projectz-triage, env: PROJECTZ_MCP_SERVER)",
    "  --repo-dir <path>          Target repository directory (default: cwd)",
    "  --worktree-dir <path>      Base directory for per-ticket git worktrees",
    "  --concurrency <1..16>      Max concurrent agent runs (default: 1)",
    "  --claim-mode <mode>        Lease mode: client|agent (default: client)",
    "  --lease-ttl <30..3600>     Lease TTL in seconds (default: 900)",
    "  --poll-fallback-ms <ms>    Fallback sync_ready interval, 0 disables (default: 30000)",
    "  --once                     Run at most one ticket (or exit if none ready) then stop",
    "  --dry-run                  Preview ready tickets and commands without claiming or spawning",
    "  -v, --version              Show CLI version",
    "  -h, --help                 Show this help text",
    "",
    "Configuration (auto-resolved when omitted):",
    "  Project files (walked up from --repo-dir / cwd, stopping at .git):",
    "    .projectz.json, .agent/projectz.json, .agent/orchestrate.md",
    "  Global config (under --config-dir / PROJECTZ_CONFIG_DIR / ~/.config/projectz):",
    "    config.json and matched <slug>-tokens.json (builder_agent / reviewer_agent / triage_agent)",
  ].join("\n");
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseStrictInt(raw: string, flagName: string): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Invalid integer for ${flagName}: '${raw}'`);
  }
  return Number.parseInt(raw.trim(), 10);
}

function parseBooleanFlag(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new Error(`Invalid boolean for ${flagName}: '${raw}'`);
}

const BOOLEAN_FLAGS = new Set([
  "--once",
  "--dry-run",
  "--advisory",
  "--no-qr",
  "--no-wait",
  "--new-key",
  "--resume",
  "--connect",
]);

export function isVersionRequest(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      return false;
    }
    if (token === "-v" || token === "--version") {
      return true;
    }
    if (token.startsWith("--") && !token.includes("=") && !BOOLEAN_FLAGS.has(token)) {
      i += 1;
    }
  }
  return false;
}

export function resolveWorkerClientConfig(
  cli: ResolveProjectzConfigCliOverrides = {},
  env?: Record<string, string | undefined>,
  options?: ParseWorkerCliOptions
): WorkerClientConfig {
  const activeEnv = env ?? process.env;
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const useHostHomeFallback = env === undefined || env === process.env;

  const resolved = resolveProjectzConfig({
    cli: {
      ...cli,
      configDir: cli.configDir ?? options?.configDir,
    },
    env: activeEnv,
    cwd,
    useHostHomeFallback,
  });

  const raw: Record<string, unknown> = {
    url: cli.url !== undefined && cli.url.trim() === "" ? cli.url : resolved.url,
    project:
      cli.project !== undefined && cli.project.trim() === "" ? cli.project : resolved.project,
    token: resolved.token,
    devActorId: resolved.devActorId,
    clientId: resolved.clientId,
    name: resolved.name,
    hostname: resolved.hostname,
    lane: resolved.lane,
    role: resolved.role,
    reviewFocus: resolved.reviewFocus,
    isAdvisory: resolved.isAdvisory,
    baseBranch: resolved.baseBranch,
    runtime: resolved.runtime,
    agentBin: resolved.agentBin,
    agentArgs: resolved.agentArgs,
    customCmd: resolved.customCmd,
    model: resolved.model,
    effort: resolved.effort,
    skill: resolved.skill,
    skillPath:
      cli.skillPath !== undefined && cli.skillPath.trim() === ""
        ? cli.skillPath
        : resolved.skillPath,
    mcpServer: resolved.mcpServer,
    repoDir: resolved.repoDir,
    worktreeDir: resolved.worktreeDir,
    maxConcurrency: resolved.maxConcurrency,
    claimMode: resolved.claimMode,
    leaseTtlSeconds: resolved.leaseTtlSeconds,
    pollFallbackMs: resolved.pollFallbackMs,
    once: resolved.once,
    dryRun: resolved.dryRun,
    help: false,
  };

  const parsed = WorkerClientConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    const missingUrlOrProject = parsed.error.issues.some(
      (issue) => issue.path[0] === "url" || issue.path[0] === "project"
    );
    const hint = missingUrlOrProject
      ? " (set via CLI flags, environment variables, .projectz.json, .agent/orchestrate.md, or ~/.config/projectz/)"
      : "";
    throw new Error(`Invalid worker client configuration: ${details}${hint}`);
  }

  const detectEnv = useHostHomeFallback ? undefined : activeEnv;
  return resolved.skillPath === undefined
    ? {
        ...parsed.data,
        skillPath: detectSkillPath(parsed.data.repoDir, parsed.data.skill, { env: detectEnv }),
      }
    : parsed.data;
}

export interface SetupConnectConfigInput {
  setupConfig: WorkerSetupConfig;
  serverUrl: string;
  project: string;
  token: string;
  slug?: string;
}

export function resolveSetupConnectConfig(
  input: SetupConnectConfigInput,
  env?: Record<string, string | undefined>,
  options?: ParseWorkerCliOptions
): WorkerClientConfig {
  const { setupConfig } = input;
  return resolveWorkerClientConfig(
    {
      url: input.serverUrl,
      project: input.project,
      token: input.token,
      slug: input.slug ?? setupConfig.slug,
      configDir: setupConfig.configDir,
      name: setupConfig.name,
      hostname: setupConfig.hostname,
      lane: setupConfig.lane,
      role: setupConfig.role,
      reviewFocus: setupConfig.reviewFocus,
      isAdvisory: setupConfig.isAdvisory,
      runtime: setupConfig.runtime,
      repoDir: setupConfig.repoDir,
    },
    env,
    {
      cwd: options?.cwd ?? setupConfig.repoDir,
      configDir: options?.configDir ?? setupConfig.configDir,
    }
  );
}

export function parseWorkerCliArgs(
  argv: readonly string[],
  env?: Record<string, string | undefined>,
  options?: ParseWorkerCliOptions
): ParsedWorkerCliResult {
  const agentArgs: string[] = [];
  const cli: ResolveProjectzConfigCliOverrides = {
    agentArgs,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      return { help: true, usage: formatUsage() };
    }
    if (token === "--once") {
      cli.once = true;
      continue;
    }
    if (token === "--dry-run") {
      cli.dryRun = true;
      continue;
    }

    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: '${token}'`);
    }

    const eqIndex = token.indexOf("=");
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

    const readValue = (): string => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case "--url":
        cli.url = readValue();
        break;
      case "--project":
        cli.project = readValue();
        break;
      case "--slug":
        cli.slug = readValue();
        break;
      case "--token-file":
        cli.tokenFile = readValue();
        break;
      case "--config-dir":
        cli.configDir = readValue();
        break;
      case "--actor":
        cli.actor = readValue();
        break;
      case "--token":
        cli.token = readValue();
        break;
      case "--dev-actor-id":
        cli.devActorId = readValue();
        break;
      case "--client-id":
        cli.clientId = readValue();
        break;
      case "--name":
        cli.name = readValue();
        break;
      case "--hostname":
        cli.hostname = readValue();
        break;
      case "--lane":
        cli.lane = readValue();
        break;
      case "--role":
        cli.role = readValue();
        break;
      case "--focus":
        cli.reviewFocus = readValue();
        break;
      case "--advisory":
        cli.isAdvisory =
          inlineValue !== undefined ? parseBooleanFlag(inlineValue, "--advisory") : true;
        break;
      case "--base-branch":
        cli.baseBranch = readValue();
        break;
      case "--runtime":
        cli.runtime = readValue();
        break;
      case "--agent-bin":
        cli.agentBin = readValue();
        break;
      case "--agent-arg":
        agentArgs.push(readValue());
        break;
      case "--custom-cmd":
        cli.customCmd = readValue();
        break;
      case "--model":
        cli.model = readValue();
        break;
      case "--effort":
        cli.effort = readValue();
        break;
      case "--skill":
        cli.skill = readValue();
        break;
      case "--skill-path":
        cli.skillPath = readValue();
        break;
      case "--mcp-server":
        cli.mcpServer = readValue();
        break;
      case "--repo-dir":
        cli.repoDir = readValue();
        break;
      case "--worktree-dir":
        cli.worktreeDir = readValue();
        break;
      case "--concurrency":
        cli.maxConcurrency = parseStrictInt(readValue(), "--concurrency");
        break;
      case "--claim-mode":
        cli.claimMode = readValue();
        break;
      case "--lease-ttl":
        cli.leaseTtlSeconds = parseStrictInt(readValue(), "--lease-ttl");
        break;
      case "--poll-fallback-ms":
        cli.pollFallbackMs = parseStrictInt(readValue(), "--poll-fallback-ms");
        break;
      default:
        throw new Error(`Unknown option: '${flag}'`);
    }
  }

  return { help: false, config: resolveWorkerClientConfig(cli, env, options) };
}

export function parseWorkerSetupArgs(
  argv: readonly string[],
  env?: Record<string, string | undefined>,
  options?: ParseWorkerCliOptions
): ParsedWorkerSetupResult {
  const cli: ResolveProjectzConfigCliOverrides = {};
  let newKey = false;
  let noQr = false;
  let noWait = false;
  let resume = false;
  let connect = false;
  let expiresIn: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      return { help: true, usage: formatUsage() };
    }
    if (token === "--new-key") {
      newKey = true;
      continue;
    }
    if (token === "--no-qr") {
      noQr = true;
      continue;
    }
    if (token === "--no-wait") {
      noWait = true;
      continue;
    }
    if (token === "--resume") {
      resume = true;
      continue;
    }
    if (token === "--connect") {
      connect = true;
      continue;
    }

    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: '${token}'`);
    }

    const eqIndex = token.indexOf("=");
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

    const readValue = (): string => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case "--url":
        cli.url = readValue();
        break;
      case "--project":
        cli.project = readValue();
        break;
      case "--slug":
        cli.slug = readValue();
        break;
      case "--config-dir":
        cli.configDir = readValue();
        break;
      case "--name":
        cli.name = readValue();
        break;
      case "--hostname":
        cli.hostname = readValue();
        break;
      case "--lane":
        cli.lane = readValue();
        break;
      case "--role":
        cli.role = readValue();
        break;
      case "--runtime":
        cli.runtime = readValue();
        break;
      case "--focus":
        cli.reviewFocus = readValue();
        break;
      case "--advisory":
        cli.isAdvisory =
          inlineValue !== undefined ? parseBooleanFlag(inlineValue, "--advisory") : true;
        break;
      case "--repo-dir":
        cli.repoDir = readValue();
        break;
      case "--expires-in":
        expiresIn = parseStrictInt(readValue(), "--expires-in");
        break;
      default:
        throw new Error(`Unknown setup option: '${flag}'`);
    }
  }

  const activeEnv = env ?? process.env;
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const useHostHomeFallback = env === undefined || env === process.env;

  const resolvedConfigDir = resolveConfigDir(
    activeEnv,
    cli.configDir ?? options?.configDir,
    useHostHomeFallback,
    cwd
  );

  const pendingSession =
    resume && resolvedConfigDir
      ? loadPendingDeviceAuth(path.join(resolvedConfigDir, DEFAULT_PENDING_AUTH_FILENAME))
      : undefined;

  const resolved = resolveProjectzConfig({
    cli: {
      ...cli,
      configDir: cli.configDir ?? options?.configDir,
      token: "__setup_placeholder__",
    },
    env: activeEnv,
    cwd,
    useHostHomeFallback,
    failOnMissingCliSlugTokenFile: false,
  });

  const explicitEmptyUrl = cli.url !== undefined && cli.url.trim() === "";
  const explicitCliOrEnvUrl = nonEmpty(cli.url) ?? nonEmpty(activeEnv.PROJECTZ_URL);
  const urlCandidate = explicitEmptyUrl
    ? cli.url
    : (explicitCliOrEnvUrl ?? pendingSession?.serverUrl ?? resolved.url);
  const projectCandidate =
    nonEmpty(cli.project) ??
    nonEmpty(activeEnv.PROJECTZ_PROJECT) ??
    pendingSession?.project ??
    resolved.project;
  const slugCandidate =
    nonEmpty(cli.slug) ??
    nonEmpty(activeEnv.PROJECTZ_SLUG) ??
    pendingSession?.slug ??
    resolved.slug;
  const roleCandidate =
    nonEmpty(cli.role) ??
    nonEmpty(activeEnv.PROJECTZ_ROLE) ??
    pendingSession?.role ??
    resolved.role;

  const raw: Record<string, unknown> = {
    url: urlCandidate,
    project: projectCandidate,
    slug: slugCandidate,
    configDir: resolved.configDir ?? resolvedConfigDir,
    role: roleCandidate,
    name: resolved.name,
    hostname: resolved.hostname,
    lane: resolved.lane,
    runtime: resolved.runtime,
    reviewFocus: resolved.reviewFocus,
    isAdvisory: resolved.isAdvisory,
    expiresIn,
    newKey,
    noQr,
    noWait,
    resume,
    connect,
    help: false,
    repoDir: resolved.repoDir,
  };

  const parsed = WorkerSetupConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid worker setup configuration: ${details}`);
  }

  return { help: false, config: parsed.data };
}
