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

export function formatUsage(): string {
  return [
    "Usage: projectz-worker --url <url> --project <idOrKey> [options]",
    "       projectz-reviewer --url <url> --project <idOrKey> [options]",
    "",
    "Options:",
    "  --url <url>                Control plane base URL (env: PROJECTZ_URL)",
    "  --project <idOrKey>        Project ID or key (env: PROJECTZ_PROJECT)",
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
  env: Record<string, string | undefined> = process.env
): ParsedWorkerCliResult {
  const agentArgs: string[] = [];
  const raw: Record<string, unknown> = {
    url: nonEmpty(env.PROJECTZ_URL),
    project: nonEmpty(env.PROJECTZ_PROJECT),
    token: nonEmpty(env.PROJECTZ_TOKEN),
    devActorId: nonEmpty(env.PROJECTZ_DEV_ACTOR_ID),
    clientId: nonEmpty(env.PROJECTZ_CLIENT_ID),
    name: nonEmpty(env.PROJECTZ_WORKER_NAME) ?? nonEmpty(env.PROJECTZ_NAME),
    hostname: nonEmpty(env.PROJECTZ_HOSTNAME),
    lane: nonEmpty(env.PROJECTZ_LANE),
    role: nonEmpty(env.PROJECTZ_ROLE) ?? nonEmpty(env.PROJECTZ_DEFAULT_ROLE),
    reviewFocus: nonEmpty(env.PROJECTZ_REVIEW_FOCUS),
    baseBranch: nonEmpty(env.PROJECTZ_BASE_BRANCH),
    runtime: nonEmpty(env.PROJECTZ_RUNTIME),
    agentBin: nonEmpty(env.PROJECTZ_AGENT_BIN),
    agentArgs,
    customCmd: nonEmpty(env.PROJECTZ_CUSTOM_CMD),
    model: nonEmpty(env.PROJECTZ_MODEL),
    effort: nonEmpty(env.PROJECTZ_EFFORT),
    skill: nonEmpty(env.PROJECTZ_SKILL),
    skillPath: nonEmpty(env.PROJECTZ_SKILL_PATH),
    mcpServer: nonEmpty(env.PROJECTZ_MCP_SERVER),
    repoDir: nonEmpty(env.PROJECTZ_REPO_DIR),
    worktreeDir: nonEmpty(env.PROJECTZ_WORKTREE_DIR),
    claimMode: nonEmpty(env.PROJECTZ_CLAIM_MODE),
    once: false,
    dryRun: false,
    help: false,
  };

  const advisoryEnv = nonEmpty(env.PROJECTZ_REVIEW_ADVISORY);
  if (advisoryEnv !== undefined) {
    raw.isAdvisory = parseBooleanFlag(advisoryEnv, "PROJECTZ_REVIEW_ADVISORY");
  }
  if (env.PROJECTZ_CONCURRENCY !== undefined && env.PROJECTZ_CONCURRENCY.trim() !== "") {
    raw.maxConcurrency = parseStrictInt(env.PROJECTZ_CONCURRENCY, "PROJECTZ_CONCURRENCY");
  }
  if (env.PROJECTZ_LEASE_TTL !== undefined && env.PROJECTZ_LEASE_TTL.trim() !== "") {
    raw.leaseTtlSeconds = parseStrictInt(env.PROJECTZ_LEASE_TTL, "PROJECTZ_LEASE_TTL");
  }
  if (env.PROJECTZ_POLL_FALLBACK_MS !== undefined && env.PROJECTZ_POLL_FALLBACK_MS.trim() !== "") {
    raw.pollFallbackMs = parseStrictInt(env.PROJECTZ_POLL_FALLBACK_MS, "PROJECTZ_POLL_FALLBACK_MS");
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      return { help: true, usage: formatUsage() };
    }
    if (token === "--once") {
      raw.once = true;
      continue;
    }
    if (token === "--dry-run") {
      raw.dryRun = true;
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
        raw.url = readValue();
        break;
      case "--project":
        raw.project = readValue();
        break;
      case "--token":
        raw.token = readValue();
        break;
      case "--dev-actor-id":
        raw.devActorId = readValue();
        break;
      case "--client-id":
        raw.clientId = readValue();
        break;
      case "--name":
        raw.name = readValue();
        break;
      case "--hostname":
        raw.hostname = readValue();
        break;
      case "--lane":
        raw.lane = readValue();
        break;
      case "--role":
        raw.role = readValue();
        break;
      case "--focus":
        raw.reviewFocus = readValue();
        break;
      case "--advisory":
        raw.isAdvisory =
          inlineValue !== undefined ? parseBooleanFlag(inlineValue, "--advisory") : true;
        break;
      case "--base-branch":
        raw.baseBranch = readValue();
        break;
      case "--runtime":
        raw.runtime = readValue();
        break;
      case "--agent-bin":
        raw.agentBin = readValue();
        break;
      case "--agent-arg":
        agentArgs.push(readValue());
        break;
      case "--custom-cmd":
        raw.customCmd = readValue();
        break;
      case "--model":
        raw.model = readValue();
        break;
      case "--effort":
        raw.effort = readValue();
        break;
      case "--skill":
        raw.skill = readValue();
        break;
      case "--skill-path":
        raw.skillPath = readValue();
        break;
      case "--mcp-server":
        raw.mcpServer = readValue();
        break;
      case "--repo-dir":
        raw.repoDir = readValue();
        break;
      case "--worktree-dir":
        raw.worktreeDir = readValue();
        break;
      case "--concurrency":
        raw.maxConcurrency = parseStrictInt(readValue(), "--concurrency");
        break;
      case "--claim-mode":
        raw.claimMode = readValue();
        break;
      case "--lease-ttl":
        raw.leaseTtlSeconds = parseStrictInt(readValue(), "--lease-ttl");
        break;
      case "--poll-fallback-ms":
        raw.pollFallbackMs = parseStrictInt(readValue(), "--poll-fallback-ms");
        break;
      default:
        throw new Error(`Unknown option: '${flag}'`);
    }
  }

  const parsed = WorkerClientConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid worker client configuration: ${details}`);
  }

  const config: WorkerClientConfig =
    raw.skillPath === undefined
      ? {
          ...parsed.data,
          skillPath: detectSkillPath(parsed.data.repoDir, parsed.data.skill, { env }),
        }
      : parsed.data;

  return { help: false, config };
}
