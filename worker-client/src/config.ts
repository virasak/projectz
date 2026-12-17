import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { HttpUrlSchema } from "../../src/domain/schemas";
import {
  DEFAULT_REVIEW_FOCUS,
  WorkerAgentRuntimeSchema,
  type WorkerClientRole,
  WorkerClientRoleSchema,
} from "../../src/domain/worker-protocol";
import { type ResolveProjectzConfigCliOverrides, resolveProjectzConfig } from "./project-config";

export const CLIENT_ID_REGEX = /^[a-zA-Z0-9._:-]{2,80}$/;

export const WorkerClaimModeSchema = z.enum(["client", "agent"]);
export type WorkerClaimMode = z.infer<typeof WorkerClaimModeSchema>;

export function buildDefaultClientId(
  hostname: string,
  pid: number,
  role: WorkerClientRole = "builder"
): string {
  const safeHost = hostname.replace(/[^a-zA-Z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "") || "host";
  const prefix = role === "reviewer" ? "rev" : "wrk";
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
    leaseTtlSeconds: z.number().int().min(60).max(3600).default(900),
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
      value.skill ?? (value.role === "reviewer" ? "projectz-review-gate" : "projectz-worker");
    const resolvedMcpServer =
      value.mcpServer ?? (value.role === "reviewer" ? "projectz-reviewer" : "projectz-builder");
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

export interface ParseWorkerCliOptions {
  cwd?: string;
  configDir?: string;
}

export function formatUsage(): string {
  return [
    "Usage: projectz-worker [options]",
    "       projectz-reviewer [options]",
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
    "  --role <role>              Worker role: builder|reviewer (default: builder, env: PROJECTZ_ROLE)",
    "  --focus <name>             Review focus filter (default: code, env: PROJECTZ_REVIEW_FOCUS)",
    "  --advisory                 Mark reviewer verdicts as advisory (env: PROJECTZ_REVIEW_ADVISORY)",
    "  --base-branch <name>       Default base branch for review diffs (env: PROJECTZ_BASE_BRANCH)",
    "  --runtime <name>           Agent runtime: agy|claude|codex|custom (default: agy)",
    "  --agent-bin <path>         Override agent binary path (env: PROJECTZ_AGENT_BIN)",
    "  --agent-arg <arg>          Extra agent CLI arg (repeatable)",
    "  --custom-cmd <cmd>         Custom command template for --runtime custom",
    "  --model <model>            Model name passed to agent runtime (env: PROJECTZ_MODEL)",
    "  --effort <effort>          Effort level passed to agy runtime (env: PROJECTZ_EFFORT)",
    "  --skill <name>             Skill slash command (default: projectz-worker or projectz-review-gate)",
    "  --skill-path <path>        Explicit path to SKILL.md",
    "  --mcp-server <name>        Role MCP server name (default: projectz-builder or projectz-reviewer, env: PROJECTZ_MCP_SERVER)",
    "  --repo-dir <path>          Target repository directory (default: cwd)",
    "  --worktree-dir <path>      Base directory for per-ticket git worktrees",
    "  --concurrency <1..16>      Max concurrent agent runs (default: 1)",
    "  --claim-mode <mode>        Lease mode: client|agent (default: client)",
    "  --lease-ttl <60..3600>     Lease TTL in seconds (default: 900)",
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
    "    config.json and matched <slug>-tokens.json (builder_agent / reviewer_agent)",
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
  const config: WorkerClientConfig =
    resolved.skillPath === undefined
      ? {
          ...parsed.data,
          skillPath: detectSkillPath(parsed.data.repoDir, parsed.data.skill, { env: detectEnv }),
        }
      : parsed.data;

  return { help: false, config };
}
