import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DEVICE_AUTH_MAX_EXPIRES_IN_SECONDS } from "../../src/domain/device-auth";
import { HttpUrlSchema } from "../../src/domain/schemas";
import {
  DEFAULT_REVIEW_FOCUS,
  type WorkerAgentRuntime,
  WorkerAgentRuntimeSchema,
  type WorkerClientRole,
  WorkerClientRoleSchema,
} from "../../src/domain/worker-protocol";
import { commandExists } from "./agents/process";
import { getCodingAgentAdapter } from "./agents/registry";
import {
  DEFAULT_PENDING_AUTH_FILENAME,
  deriveDefaultSlug,
  loadPendingDeviceAuth,
} from "./device-auth";
import { redactCommandText, redactSecretArgs } from "./logger";
import {
  type ResolvedProjectzConfig,
  type ResolveProjectzConfigCliOverrides,
  resolveConfigDir,
  resolveProjectzConfig,
} from "./project-config";
import { getEffortWarning } from "./spawner";

export const CLIENT_ID_REGEX = /^[a-zA-Z0-9._:-]{2,80}$/;

export const WorkerClaimModeSchema = z.enum(["client", "agent"]);
export type WorkerClaimMode = z.infer<typeof WorkerClaimModeSchema>;

export function buildDefaultClientId(
  hostname: string,
  pid: number,
  role: WorkerClientRole = "builder"
): string {
  const safeHost = hostname.replace(/[^a-zA-Z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "") || "host";
  const prefix = role === "triage" ? "tri" : role === "reviewer" ? "rev" : "bld";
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

const WorkerClientConfigBaseShape = {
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
};

const WorkerClientConfigBaseSchema = z.object(WorkerClientConfigBaseShape);
type WorkerClientConfigBase = z.output<typeof WorkerClientConfigBaseSchema>;

function applyWorkerConfigDefaults<T extends WorkerClientConfigBase>(value: T) {
  const resolvedSkill =
    value.skill ??
    (value.role === "triage"
      ? "projectz-pm"
      : value.role === "reviewer"
        ? "projectz-review-gate"
        : "projectz-builder");
  const resolvedMcpServer =
    value.mcpServer ??
    (value.role === "triage"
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
}

export const WorkerClientConfigSchema = z
  .object({
    url: HttpUrlSchema.transform((val) => val.replace(/\/+$/, "")),
    project: z.string().trim().min(1, "Project ID or key is required"),
    ...WorkerClientConfigBaseShape,
  })
  .superRefine((value, ctx) => {
    if (!value.dryRun) {
      const validationError = getCodingAgentAdapter(value.runtime).validateConfig?.(value);
      if (validationError) {
        ctx.addIssue({
          code: "custom",
          path: ["customCmd"],
          message: validationError,
        });
      }
    }
  })
  .transform(applyWorkerConfigDefaults);

const WorkerConfigInspectSchema = z
  .object({
    url: HttpUrlSchema.transform((val) => val.replace(/\/+$/, "")).optional(),
    project: z.string().trim().min(1, "Project ID or key is required").optional(),
    ...WorkerClientConfigBaseShape,
    builderRuntime: WorkerAgentRuntimeSchema.default("agy"),
    reviewerRuntime: WorkerAgentRuntimeSchema.default("agy"),
    triageRuntime: WorkerAgentRuntimeSchema.default("agy"),
  })
  .transform(applyWorkerConfigDefaults);

export type WorkerClientConfig = z.output<typeof WorkerClientConfigSchema>;

export interface InspectedWorkerConfig {
  url: string | null;
  project: string | null;
  projectId: string | null;
  projectKey: string | null;
  repoId: string | null;
  slug: string | null;
  actorId: string | null;
  hasToken: boolean;
  devActorId: string | null;
  clientId: string;
  name: string;
  hostname: string;
  lane: string | null;
  role: WorkerClientRole;
  reviewFocus: string;
  isAdvisory: boolean;
  baseBranch: string | null;
  runtime: WorkerAgentRuntime;
  builderRuntime: WorkerAgentRuntime;
  reviewerRuntime: WorkerAgentRuntime;
  triageRuntime: WorkerAgentRuntime;
  agentBin: string | null;
  agentArgs: string[];
  customCmd: string | null;
  model: string | null;
  effort: string | null;
  skill: string;
  skillPath: string | null;
  mcpServer: string;
  repoDir: string;
  worktreeDir: string | null;
  configDir: string | null;
  maxConcurrency: number;
  claimMode: WorkerClaimMode;
  leaseTtlSeconds: number;
  pollFallbackMs: number;
  once: boolean;
  dryRun: boolean;
  sources: {
    projectRoot: string | null;
    gitRoot: string | null;
    projectJsonPath: string | null;
    orchestratePath: string | null;
    globalConfigPath: string | null;
    configFilePath: string | null;
    matchedGlobalProjectKey: string | null;
    tokenFile: string | null;
  };
  warnings: string[];
}

export type ParsedWorkerCliResult =
  { help: true; usage: string } | { help: false; config: WorkerClientConfig };

export type ParsedWorkerConfigResult =
  { help: true; usage: string } | { help: false; json: boolean; config: InspectedWorkerConfig };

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
  { help: true; usage: string } | { help: false; config: WorkerSetupConfig };

export interface ParseWorkerCliOptions {
  cwd?: string;
  configDir?: string;
  commandExists?: (command: string) => boolean;
}

export function formatUsage(): string {
  return [
    "Usage: projectz-builder [options]",
    "       projectz-builder setup [options]",
    "       projectz-builder config [options]",
    "       projectz-reviewer [options]",
    "       projectz-reviewer setup [options]",
    "       projectz-reviewer config [options]",
    "       projectz-triage [options]",
    "       projectz-triage setup [options]",
    "       projectz-triage config [options]",
    "       projectz-worker [--roles <csv>] [options]",
    "       projectz-worker config [--json] [--roles <csv>] [options]",
    "",
    "Setup subcommand (device authorization):",
    "  projectz-builder setup --url <url> [--project <idOrKey>] [--slug <slug>]",
    "  --new-key                  Generate a new Ed25519 device keypair",
    "  --no-qr                    Do not print the terminal QR code",
    "  --no-wait                  Print URL/code, save pending session, and exit",
    "  --resume                   Resume polling the saved pending session",
    "  --connect                  Start the worker immediately after approval",
    "  --expires-in <seconds>     Requested enrollment TTL (60..1800)",
    "",
    "Config subcommand (inspect resolved config):",
    "  projectz-builder config [--json] [options]",
    "  --json                     Print resolved configuration and sources as JSON",
    "",
    "Options:",
    "  --url <url>                Control plane base URL (env: PROJECTZ_URL)",
    "  --project <idOrKey>        Project ID or key (env: PROJECTZ_PROJECT)",
    "  --slug <slug>              Config slug for ~/.config/projectz/<slug>-tokens.json (env: PROJECTZ_SLUG)",
    "  --token-file <path>        Path to projectz tokens JSON file (env: PROJECTZ_TOKEN_FILE)",
    "  --config-dir <dir>         Override config directory (default: ~/.config/projectz, env: PROJECTZ_CONFIG_DIR)",
    "  --config <path>            Explicit JSON config file overriding <config-dir>/config.json (env: PROJECTZ_CONFIG_FILE)",
    "  --actor <id>               Select actor ID from token file (env: PROJECTZ_ACTOR)",
    "  --token <token>            Bearer auth token (env: PROJECTZ_TOKEN)",
    "  --dev-actor-id <actorId>   Dev bypass actor header (env: PROJECTZ_DEV_ACTOR_ID)",
    "  --client-id <id>           Worker client ID (env: PROJECTZ_CLIENT_ID)",
    "  --name <name>              Worker display name (default: hostname)",
    "  --hostname <host>          Reported hostname (default: os.hostname())",
    "  --lane <lane>              Optional lane filter (env: PROJECTZ_LANE)",
    "  --role <role>              Worker role: builder|reviewer|triage (default: builder, env: PROJECTZ_ROLE)",
    "  --focus <name>             Review focus filter (default: code, env: PROJECTZ_REVIEW_FOCUS)",
    "  --advisory                 Mark reviewer verdicts as advisory (env: PROJECTZ_REVIEW_ADVISORY)",
    "  --base-branch <name>       Default base branch for new builder worktrees and review diffs (env: PROJECTZ_BASE_BRANCH)",
    "  --runtime <name>           Agent runtime: agy|claude|codex|grok|acp|custom (default: agy; codex defaults to --full-auto; grok defaults to --always-approve --output-format stream-json unless overridden via --agent-arg; acp speaks JSON-RPC 2.0 over stdio, default opencode acp; session/set_model method-not-found is a non-fatal warning)",
    "  --agent-bin <path>         Override agent binary path (env: PROJECTZ_AGENT_BIN)",
    "  --agent-arg <arg>          Extra agent CLI arg (repeatable)",
    "  --custom-cmd <cmd>         Custom command template for --runtime custom (supports {model}, {prompt}, {workItemId}, {itemKey}, {projectId}, {projectKey}, {branch}, {repoDir}, {mcpServer}, {fencingToken}, {reviewedSha}, {baseSha}, {frozenDefaultSha}, {reviewFocus})",
    "  --model <model>            Model name passed to the agent (env: PROJECTZ_MODEL). agy startup rejects an id that 'agy models' does not list; grok startup rejects an id that 'grok models' does not list",
    "  --effort <effort>          Effort level (agy and grok; ignored with warning on other runtimes; env: PROJECTZ_EFFORT). agy allows only none, low, medium, high, xhigh, or max; grok allows only low, medium, high, or xhigh",
    "  --skill <name>             Skill slash command (default: projectz-builder, projectz-review-gate, or projectz-pm)",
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
  "--json",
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

function buildRawWorkerConfig(
  cli: ResolveProjectzConfigCliOverrides,
  resolved: ResolvedProjectzConfig
): Record<string, unknown> {
  return {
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
}

function formatZodConfigIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
    .join("; ");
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

  const parsed = WorkerClientConfigSchema.safeParse(buildRawWorkerConfig(cli, resolved));
  if (!parsed.success) {
    const details = formatZodConfigIssues(parsed.error);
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

export function inspectWorkerConfig(
  cli: ResolveProjectzConfigCliOverrides = {},
  env?: Record<string, string | undefined>,
  options?: ParseWorkerCliOptions
): InspectedWorkerConfig {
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

  const parsed = WorkerConfigInspectSchema.safeParse({
    ...buildRawWorkerConfig(cli, resolved),
    builderRuntime: resolved.builderRuntime,
    reviewerRuntime: resolved.reviewerRuntime,
    triageRuntime: resolved.triageRuntime,
  });
  if (!parsed.success) {
    throw new Error(`Invalid worker client configuration: ${formatZodConfigIssues(parsed.error)}`);
  }

  const data = parsed.data;
  const detectEnv = useHostHomeFallback ? undefined : activeEnv;
  const skillPath =
    resolved.skillPath === undefined
      ? (detectSkillPath(data.repoDir, data.skill, { env: detectEnv }) ?? null)
      : (data.skillPath ?? null);

  const warnings: string[] = [];
  if (data.url === undefined) {
    warnings.push(
      "url is not configured (set via --url, PROJECTZ_URL, .projectz.json, .agent/orchestrate.md, or ~/.config/projectz/)."
    );
  }
  if (data.project === undefined) {
    warnings.push(
      "project is not configured (set via --project, PROJECTZ_PROJECT, .projectz.json, .agent/orchestrate.md, or ~/.config/projectz/)."
    );
  }
  const configWarning = getCodingAgentAdapter(data.runtime).validateConfig?.(data);
  if (configWarning) {
    warnings.push(`${configWarning}.`);
  }
  const effortWarning = getEffortWarning(data.runtime, data.effort);
  if (effortWarning !== null) {
    warnings.push(effortWarning);
  }
  warnings.push(
    ...getCodingAgentAdapter(data.runtime).collectInspectWarnings(
      {
        agentBin: data.agentBin,
        customCmd: data.customCmd,
        model: data.model,
        effort: data.effort,
        dryRun: data.dryRun,
      },
      { commandExists: options?.commandExists ?? commandExists }
    )
  );

  return {
    url: data.url ?? null,
    project: data.project ?? null,
    projectId: resolved.projectId ?? null,
    projectKey: resolved.projectKey ?? null,
    repoId: resolved.repoId ?? null,
    slug: resolved.slug ?? null,
    actorId: resolved.actorId ?? null,
    hasToken: Boolean(data.token),
    devActorId: data.devActorId ?? null,
    clientId: data.clientId,
    name: data.name,
    hostname: data.hostname,
    lane: data.lane ?? null,
    role: data.role,
    reviewFocus: data.reviewFocus,
    isAdvisory: data.isAdvisory,
    baseBranch: data.baseBranch ?? null,
    runtime: data.runtime,
    builderRuntime: data.builderRuntime,
    reviewerRuntime: data.reviewerRuntime,
    triageRuntime: data.triageRuntime,
    agentBin: data.agentBin ?? null,
    agentArgs: redactSecretArgs(data.agentArgs),
    customCmd: data.customCmd ? redactCommandText(data.customCmd) : null,
    model: data.model ?? null,
    effort: data.effort ?? null,
    skill: data.skill,
    skillPath,
    mcpServer: data.mcpServer,
    repoDir: data.repoDir,
    worktreeDir: data.worktreeDir ?? null,
    configDir: resolved.configDir ?? null,
    maxConcurrency: data.maxConcurrency,
    claimMode: data.claimMode,
    leaseTtlSeconds: data.leaseTtlSeconds,
    pollFallbackMs: data.pollFallbackMs,
    once: data.once,
    dryRun: data.dryRun,
    sources: {
      projectRoot: resolved.projectFiles.projectRoot ?? null,
      gitRoot: resolved.projectFiles.gitRoot ?? null,
      projectJsonPath: resolved.projectFiles.projectJsonPath ?? null,
      orchestratePath: resolved.projectFiles.orchestratePath ?? null,
      globalConfigPath: resolved.globalConfigPath ?? null,
      configFilePath: resolved.configFilePath ?? null,
      matchedGlobalProjectKey: resolved.matchedGlobalProjectKey ?? null,
      tokenFile: resolved.tokenProfile?.filePath ?? null,
    },
    warnings,
  };
}

export function formatInspectedWorkerConfig(config: InspectedWorkerConfig): string {
  const lines: string[] = [
    "Effective config:",
    `  role: ${config.role}`,
    `  url: ${config.url ?? "(unset)"}`,
    `  project: ${config.project ?? "(unset)"}`,
    `  projectId: ${config.projectId ?? "(unset)"}`,
    `  projectKey: ${config.projectKey ?? "(unset)"}`,
    `  slug: ${config.slug ?? "(unset)"}`,
    `  actorId: ${config.actorId ?? "(unset)"}`,
    `  hasToken: ${String(config.hasToken)}`,
    `  runtime: ${config.runtime}`,
    `  builderRuntime: ${config.builderRuntime}`,
    `  reviewerRuntime: ${config.reviewerRuntime}`,
    `  triageRuntime: ${config.triageRuntime}`,
    `  model: ${config.model ?? "(unset)"}`,
    `  effort: ${config.effort ?? "(unset)"}`,
    `  agentBin: ${config.agentBin ?? "(default)"}`,
    `  agentArgs: ${config.agentArgs.length > 0 ? config.agentArgs.join(" ") : "(none)"}`,
  ];
  if (config.customCmd !== null) {
    lines.push(`  customCmd: ${config.customCmd}`);
  }
  lines.push(
    `  skill: ${config.skill}`,
    `  skillPath: ${config.skillPath ?? "(unset)"}`,
    `  mcpServer: ${config.mcpServer}`,
    `  lane: ${config.lane ?? "(all)"}`,
    `  baseBranch: ${config.baseBranch ?? "(auto)"}`,
    `  repoDir: ${config.repoDir}`,
    `  worktreeDir: ${config.worktreeDir ?? "(unset)"}`,
    `  configDir: ${config.configDir ?? "(unset)"}`,
    `  clientId: ${config.clientId}`,
    `  name: ${config.name}`,
    `  hostname: ${config.hostname}`,
    `  maxConcurrency: ${config.maxConcurrency}`,
    `  claimMode: ${config.claimMode}`,
    `  leaseTtlSeconds: ${config.leaseTtlSeconds}`,
    `  pollFallbackMs: ${config.pollFallbackMs}`
  );
  if (config.role === "reviewer") {
    lines.push(
      `  reviewFocus: ${config.reviewFocus}`,
      `  isAdvisory: ${String(config.isAdvisory)}`
    );
  }
  lines.push(
    "",
    "Sources:",
    `  projectRoot: ${config.sources.projectRoot ?? "(none)"}`,
    `  gitRoot: ${config.sources.gitRoot ?? "(none)"}`,
    `  projectJsonPath: ${config.sources.projectJsonPath ?? "(none)"}`,
    `  orchestratePath: ${config.sources.orchestratePath ?? "(none)"}`,
    `  globalConfigPath: ${config.sources.globalConfigPath ?? "(none)"}`,
    `  configFilePath: ${config.sources.configFilePath ?? "(none)"}`,
    `  matchedGlobalProjectKey: ${config.sources.matchedGlobalProjectKey ?? "(none)"}`,
    `  tokenFile: ${config.sources.tokenFile ?? "(none)"}`
  );
  if (config.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of config.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  return lines.join("\n");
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

function applySharedOverrideFlag(
  flag: string,
  readValue: () => string,
  inlineValue: string | undefined,
  cli: ResolveProjectzConfigCliOverrides
): boolean {
  switch (flag) {
    case "--url":
      cli.url = readValue();
      return true;
    case "--project":
      cli.project = readValue();
      return true;
    case "--slug":
      cli.slug = readValue();
      return true;
    case "--config-dir":
      cli.configDir = readValue();
      return true;
    case "--config":
      cli.configFile = readValue();
      return true;
    case "--name":
      cli.name = readValue();
      return true;
    case "--hostname":
      cli.hostname = readValue();
      return true;
    case "--lane":
      cli.lane = readValue();
      return true;
    case "--role":
      cli.role = readValue();
      return true;
    case "--runtime":
      cli.runtime = readValue();
      return true;
    case "--focus":
      cli.reviewFocus = readValue();
      return true;
    case "--advisory":
      cli.isAdvisory =
        inlineValue !== undefined ? parseBooleanFlag(inlineValue, "--advisory") : true;
      return true;
    case "--repo-dir":
      cli.repoDir = readValue();
      return true;
    default:
      return false;
  }
}

function applyDaemonWorkerFlag(
  flag: string,
  readValue: () => string,
  inlineValue: string | undefined,
  cli: ResolveProjectzConfigCliOverrides,
  agentArgs: string[]
): boolean {
  if (applySharedOverrideFlag(flag, readValue, inlineValue, cli)) {
    return true;
  }
  switch (flag) {
    case "--token-file":
      cli.tokenFile = readValue();
      return true;
    case "--actor":
      cli.actor = readValue();
      return true;
    case "--token":
      cli.token = readValue();
      return true;
    case "--dev-actor-id":
      cli.devActorId = readValue();
      return true;
    case "--client-id":
      cli.clientId = readValue();
      return true;
    case "--base-branch":
      cli.baseBranch = readValue();
      return true;
    case "--agent-bin":
      cli.agentBin = readValue();
      return true;
    case "--agent-arg":
      agentArgs.push(readValue());
      return true;
    case "--custom-cmd":
      cli.customCmd = readValue();
      return true;
    case "--model":
      cli.model = readValue();
      return true;
    case "--effort":
      cli.effort = readValue();
      return true;
    case "--skill":
      cli.skill = readValue();
      return true;
    case "--skill-path":
      cli.skillPath = readValue();
      return true;
    case "--mcp-server":
      cli.mcpServer = readValue();
      return true;
    case "--worktree-dir":
      cli.worktreeDir = readValue();
      return true;
    case "--concurrency":
      cli.maxConcurrency = parseStrictInt(readValue(), "--concurrency");
      return true;
    case "--claim-mode":
      cli.claimMode = readValue();
      return true;
    case "--lease-ttl":
      cli.leaseTtlSeconds = parseStrictInt(readValue(), "--lease-ttl");
      return true;
    case "--poll-fallback-ms":
      cli.pollFallbackMs = parseStrictInt(readValue(), "--poll-fallback-ms");
      return true;
    default:
      return false;
  }
}

function parseWorkerFlags(
  argv: readonly string[],
  options: { allowJson: boolean }
): { help: true } | { help: false; json: boolean; cli: ResolveProjectzConfigCliOverrides } {
  const agentArgs: string[] = [];
  const cli: ResolveProjectzConfigCliOverrides = {
    agentArgs,
  };
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      return { help: true };
    }
    if (token === "--once") {
      cli.once = true;
      continue;
    }
    if (token === "--dry-run") {
      cli.dryRun = true;
      continue;
    }
    if (options.allowJson && token === "--json") {
      json = true;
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

    if (!applyDaemonWorkerFlag(flag, readValue, inlineValue, cli, agentArgs)) {
      throw new Error(`Unknown option: '${flag}'`);
    }
  }

  return { help: false, json, cli };
}

export function parseWorkerCliArgs(
  argv: readonly string[],
  env?: Record<string, string | undefined>,
  options?: ParseWorkerCliOptions
): ParsedWorkerCliResult {
  const parsed = parseWorkerFlags(argv, { allowJson: false });
  if (parsed.help) {
    return { help: true, usage: formatUsage() };
  }
  return { help: false, config: resolveWorkerClientConfig(parsed.cli, env, options) };
}

export function parseWorkerConfigArgs(
  argv: readonly string[],
  env?: Record<string, string | undefined>,
  options?: ParseWorkerCliOptions
): ParsedWorkerConfigResult {
  const parsed = parseWorkerFlags(argv, { allowJson: true });
  if (parsed.help) {
    return { help: true, usage: formatUsage() };
  }
  return {
    help: false,
    json: parsed.json,
    config: inspectWorkerConfig(parsed.cli, env, options),
  };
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

    if (applySharedOverrideFlag(flag, readValue, inlineValue, cli)) {
      continue;
    }
    if (flag === "--expires-in") {
      expiresIn = parseStrictInt(readValue(), "--expires-in");
      continue;
    }
    throw new Error(`Unknown setup option: '${flag}'`);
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
