import { spawn } from "node:child_process";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  type WorkerClientRole,
  WorkerClientRoleSchema,
} from "../../src/domain/worker-protocol";
import {
  formatInspectedWorkerConfig,
  type InspectedWorkerConfig,
  inspectWorkerConfig,
  type ParseWorkerCliOptions,
  resolveWorkerClientConfig,
} from "./config";
import {
  type ResolveProjectzConfigCliOverrides,
  resolveProjectzConfig,
} from "./project-config";

export const ROLE_BUNDLE_FILES: Readonly<Record<WorkerClientRole, string>> = {
  triage: "triage-cli.js",
  builder: "cli.js",
  reviewer: "reviewer-cli.js",
};

export const DEFAULT_SUPERVISOR_ROLES: readonly WorkerClientRole[] = [
  "triage",
  "builder",
  "reviewer",
];

export const DEFAULT_MAX_RESTARTS = 5;
export const DEFAULT_RESTART_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_RESTART_BACKOFF_FACTOR = 2;
export const DEFAULT_RESTART_BACKOFF_CAP_MS = 30_000;
export const DEFAULT_UPTIME_RESET_MS = 60_000;
export const DEFAULT_SHUTDOWN_GRACE_MS = 25_000;

export const REJECTED_ROLE_FLAGS: readonly string[] = [
  "--role",
  "--token",
  "--actor",
  "--dev-actor-id",
  "--client-id",
  "--lane",
  "--focus",
  "--advisory",
  "--runtime",
  "--agent-bin",
  "--agent-arg",
  "--custom-cmd",
  "--model",
  "--effort",
  "--skill",
  "--skill-path",
  "--mcp-server",
  "--concurrency",
];

const REJECTED_ROLE_FLAG_SET: ReadonlySet<string> = new Set(REJECTED_ROLE_FLAGS);

export const SCRUBBED_CHILD_ENV_VARS: readonly string[] = [
  "PROJECTZ_TOKEN",
  "PROJECTZ_ROLE",
  "PROJECTZ_ACTOR",
  "PROJECTZ_DEV_ACTOR_ID",
  "PROJECTZ_CLIENT_ID",
  "PROJECTZ_LANE",
  "PROJECTZ_REVIEW_FOCUS",
  "PROJECTZ_REVIEW_ADVISORY",
  "PROJECTZ_RUNTIME",
  "PROJECTZ_AGENT_BIN",
  "PROJECTZ_CUSTOM_CMD",
  "PROJECTZ_MODEL",
  "PROJECTZ_EFFORT",
  "PROJECTZ_SKILL",
  "PROJECTZ_SKILL_PATH",
  "PROJECTZ_MCP_SERVER",
  "PROJECTZ_CONCURRENCY",
];

const SHARED_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--url",
  "--project",
  "--slug",
  "--token-file",
  "--config-dir",
  "--config",
  "--base-branch",
  "--repo-dir",
  "--worktree-dir",
  "--name",
  "--hostname",
  "--claim-mode",
  "--lease-ttl",
  "--poll-fallback-ms",
]);

const SHARED_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["--once", "--dry-run"]);

const SUPERVISOR_VALUE_FLAGS: ReadonlySet<string> = new Set(["--roles", "--max-restarts"]);

const SINGLE_ROLE_HINT =
  "Use projectz-triage, projectz-builder, or projectz-reviewer for role-specific configuration.";

export function formatSupervisorUsage(): string {
  return [
    "Usage: projectz-worker [options]",
    "       projectz-worker config [--json] [options]",
    "",
    "Runs multiple role worker daemons (triage, builder, reviewer) under one supervisor.",
    "Configure per-role settings in .projectz.json or ~/.config/projectz/config.json.",
    "",
    "Supervisor options:",
    "  --roles <csv>              Comma-separated roles: triage,builder,reviewer",
    "                             (default: roles from config, else triage,builder,reviewer)",
    `  --max-restarts <n>         Max consecutive rapid restarts per role (default: ${DEFAULT_MAX_RESTARTS}, 0 disables)`,
    "",
    "Config subcommand:",
    "  projectz-worker config [--json] [--roles <csv>] [options]",
    "  --json                     Print per-role resolved configs and conflicts as JSON",
    "",
    "Shared options (forwarded to each role child):",
    "  --url <url>                Control plane base URL (env: PROJECTZ_URL)",
    "  --project <idOrKey>        Project ID or key (env: PROJECTZ_PROJECT)",
    "  --slug <slug>              Config slug for ~/.config/projectz/<slug>-tokens.json",
    "  --token-file <path>        Path to projectz tokens JSON file",
    "  --config-dir <dir>         Override config directory (default: ~/.config/projectz)",
    "  --config <path>            Explicit JSON config file overriding <config-dir>/config.json",
    "  --base-branch <name>       Default base branch for worktrees and review diffs",
    "  --repo-dir <path>          Target repository directory (default: cwd)",
    "  --worktree-dir <path>      Base directory for per-ticket git worktrees",
    "  --name <name>              Worker display name (default: hostname)",
    "  --hostname <host>          Reported hostname (default: os.hostname())",
    "  --claim-mode <mode>        Lease mode: client|agent",
    "  --lease-ttl <30..3600>     Lease TTL in seconds",
    "  --poll-fallback-ms <ms>    Fallback sync interval, 0 disables",
    "  --once                     Run at most one ticket per role then stop (disables restart)",
    "  --dry-run                  Preview tickets per role without claiming or spawning (disables restart)",
    "  -v, --version              Show CLI version",
    "  -h, --help                 Show this help text",
    "",
    "Role-specific flags are rejected by projectz-worker; for setup, run:",
    "  projectz-triage setup / projectz-builder setup / projectz-reviewer setup",
  ].join("\n");
}

export interface ParsedSupervisorArgs {
  mode: "run" | "config" | "help" | "version";
  roles: WorkerClientRole[] | undefined;
  maxRestarts: number;
  json: boolean;
  sharedCli: ResolveProjectzConfigCliOverrides;
  forwardedArgs: string[];
  once: boolean;
  dryRun: boolean;
}

export function parseSupervisorRolesCsv(raw: string): WorkerClientRole[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("--roles must not be empty. Expected a subset of: triage, builder, reviewer.");
  }

  const parts = trimmed.split(",");
  const seen = new Set<WorkerClientRole>();
  const roles: WorkerClientRole[] = [];

  for (const part of parts) {
    const candidate = part.trim();
    if (candidate.length === 0) {
      throw new Error(
        `Invalid empty role entry in --roles '${raw}'. Expected a subset of: triage, builder, reviewer.`
      );
    }
    if (candidate === "pm") {
      throw new Error(
        "Invalid role 'pm' in --roles. The 'pm' worker role was renamed to 'triage'; use 'triage' instead."
      );
    }
    const parsed = WorkerClientRoleSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new Error(
        `Unknown role '${candidate}' in --roles. Valid roles are: triage, builder, reviewer.`
      );
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      roles.push(parsed.data);
    }
  }

  if (roles.length === 0) {
    throw new Error("--roles must specify at least one role: triage, builder, reviewer.");
  }
  return roles;
}

function parseNonNegativeInt(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid value '${raw}' for ${flagName}. Expected a non-negative integer (0 or greater).`
    );
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Invalid value '${raw}' for ${flagName}. Expected a non-negative integer (0 or greater).`
    );
  }
  return value;
}

function parseStrictIntFlag(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid integer for ${flagName}: '${raw}'`);
  }
  return Number.parseInt(trimmed, 10);
}

function applySharedCliFlag(
  flag: string,
  value: string,
  sharedCli: ResolveProjectzConfigCliOverrides
): void {
  switch (flag) {
    case "--url":
      sharedCli.url = value;
      return;
    case "--project":
      sharedCli.project = value;
      return;
    case "--slug":
      sharedCli.slug = value;
      return;
    case "--token-file":
      sharedCli.tokenFile = value;
      return;
    case "--config-dir":
      sharedCli.configDir = value;
      return;
    case "--config":
      sharedCli.configFile = value;
      return;
    case "--base-branch":
      sharedCli.baseBranch = value;
      return;
    case "--repo-dir":
      sharedCli.repoDir = value;
      return;
    case "--worktree-dir":
      sharedCli.worktreeDir = value;
      return;
    case "--name":
      sharedCli.name = value;
      return;
    case "--hostname":
      sharedCli.hostname = value;
      return;
    case "--claim-mode":
      sharedCli.claimMode = value;
      return;
    case "--lease-ttl":
      sharedCli.leaseTtlSeconds = parseStrictIntFlag(value, "--lease-ttl");
      return;
    case "--poll-fallback-ms":
      sharedCli.pollFallbackMs = parseStrictIntFlag(value, "--poll-fallback-ms");
      return;
    default:
      return;
  }
}

export function assertSupervisorEnvAllowed(env: Record<string, string | undefined>): void {
  const rawToken = env.PROJECTZ_TOKEN;
  if (rawToken !== undefined && rawToken.trim().length > 0) {
    throw new Error(
      `PROJECTZ_TOKEN is not supported by projectz-worker. Configure per-role tokens in ~/.config/projectz/<slug>-tokens.json. ${SINGLE_ROLE_HINT}`
    );
  }
}

export function parseSupervisorArgs(argv: readonly string[]): ParsedSupervisorArgs {
  let mode: "run" | "config" = "run";
  let startIndex = 0;

  if (argv[0] === "setup") {
    throw new Error(
      "The 'setup' subcommand is role-specific and cannot be run via projectz-worker. Run one of: projectz-triage setup, projectz-builder setup, or projectz-reviewer setup."
    );
  }
  if (argv[0] === "config") {
    mode = "config";
    startIndex = 1;
  }

  let roles: WorkerClientRole[] | undefined;
  let maxRestarts = DEFAULT_MAX_RESTARTS;
  let json = false;
  let once = false;
  let dryRun = false;
  let help = false;
  let version = false;
  const sharedCli: ResolveProjectzConfigCliOverrides = {};
  const forwardedArgs: string[] = [];

  for (let i = startIndex; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      version = true;
      continue;
    }

    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: '${token}'`);
    }

    const eqIndex = token.indexOf("=");
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined;

    if (REJECTED_ROLE_FLAG_SET.has(flag)) {
      throw new Error(
        `Flag '${flag}' is role-specific and cannot be used with projectz-worker. ${SINGLE_ROLE_HINT}`
      );
    }

    if (SHARED_BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined) {
        throw new Error(`Flag '${flag}' does not accept a value.`);
      }
      if (flag === "--once") {
        once = true;
        sharedCli.once = true;
      } else if (flag === "--dry-run") {
        dryRun = true;
        sharedCli.dryRun = true;
      }
      forwardedArgs.push(flag);
      continue;
    }

    if (flag === "--json") {
      if (mode !== "config") {
        throw new Error("Flag '--json' is only supported with 'projectz-worker config'.");
      }
      if (inlineValue !== undefined) {
        throw new Error("Flag '--json' does not accept a value.");
      }
      json = true;
      continue;
    }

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

    if (SUPERVISOR_VALUE_FLAGS.has(flag)) {
      const value = readValue();
      if (flag === "--roles") {
        roles = parseSupervisorRolesCsv(value);
      } else if (flag === "--max-restarts") {
        maxRestarts = parseNonNegativeInt(value, "--max-restarts");
      }
      continue;
    }

    if (SHARED_VALUE_FLAGS.has(flag)) {
      const value = readValue();
      applySharedCliFlag(flag, value, sharedCli);
      if (inlineValue !== undefined) {
        forwardedArgs.push(token);
      } else {
        forwardedArgs.push(flag, value);
      }
      continue;
    }

    throw new Error(`Unknown option: '${flag}'`);
  }

  if (help) {
    return {
      mode: "help",
      roles,
      maxRestarts,
      json,
      sharedCli,
      forwardedArgs,
      once,
      dryRun,
    };
  }
  if (version) {
    return {
      mode: "version",
      roles,
      maxRestarts,
      json,
      sharedCli,
      forwardedArgs,
      once,
      dryRun,
    };
  }

  return {
    mode,
    roles,
    maxRestarts,
    json,
    sharedCli,
    forwardedArgs,
    once,
    dryRun,
  };
}

export function buildScrubbedChildEnv(
  parentEnv: Record<string, string | undefined>,
  role?: WorkerClientRole
): Record<string, string | undefined> {
  const childEnv: Record<string, string | undefined> = { ...parentEnv };
  for (const key of SCRUBBED_CHILD_ENV_VARS) {
    delete childEnv[key];
  }
  if (role !== undefined) {
    childEnv.PROJECTZ_DEFAULT_ROLE = role;
  } else {
    delete childEnv.PROJECTZ_DEFAULT_ROLE;
  }
  return childEnv;
}

export function resolveSupervisorRoles(
  explicitRoles: readonly WorkerClientRole[] | undefined,
  sharedCli: ResolveProjectzConfigCliOverrides,
  env: Record<string, string | undefined>,
  options?: { cwd?: string; useHostHomeFallback?: boolean }
): WorkerClientRole[] {
  if (explicitRoles !== undefined) {
    return [...explicitRoles];
  }

  const scrubbed = buildScrubbedChildEnv(env);
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const useHostHomeFallback =
    options?.useHostHomeFallback ?? (env === process.env);

  const resolved = resolveProjectzConfig({
    cli: {
      ...sharedCli,
      token: "__supervisor_role_discovery__",
    },
    env: scrubbed,
    cwd,
    useHostHomeFallback,
    failOnMissingCliSlugTokenFile: false,
  });

  if (resolved.roles && resolved.roles.length > 0) {
    const deduped: WorkerClientRole[] = [];
    const seen = new Set<WorkerClientRole>();
    for (const role of resolved.roles) {
      if (!seen.has(role)) {
        seen.add(role);
        deduped.push(role);
      }
    }
    return deduped;
  }

  return [...DEFAULT_SUPERVISOR_ROLES];
}

export interface SupervisorConflict {
  kind: "actorId" | "devActorId" | "clientId" | "token";
  roles: WorkerClientRole[];
  message: string;
}

export interface RoleValidationResult {
  role: WorkerClientRole;
  ok: boolean;
  inspected: InspectedWorkerConfig | null;
  explicitClientId: string | null;
  errors: string[];
}

export interface SupervisorPreflightResult {
  ok: boolean;
  roles: RoleValidationResult[];
  conflicts: SupervisorConflict[];
}

function redactTokens(message: string, secrets: readonly string[]): string {
  let sanitized = message;
  for (const secret of secrets) {
    if (secret.length > 0 && sanitized.includes(secret)) {
      sanitized = sanitized.replaceAll(secret, "[REDACTED]");
    }
  }
  return sanitized;
}

function findDuplicateRoles(
  entries: ReadonlyArray<{ role: WorkerClientRole; value: string | undefined }>
): Array<{ value: string; roles: WorkerClientRole[] }> {
  const byValue = new Map<string, WorkerClientRole[]>();
  for (const entry of entries) {
    if (!entry.value) {
      continue;
    }
    const existing = byValue.get(entry.value);
    if (existing) {
      existing.push(entry.role);
    } else {
      byValue.set(entry.value, [entry.role]);
    }
  }
  const duplicates: Array<{ value: string; roles: WorkerClientRole[] }> = [];
  for (const [value, roles] of byValue.entries()) {
    if (roles.length > 1) {
      duplicates.push({ value, roles });
    }
  }
  return duplicates;
}

function collectCrossRoleConflicts(
  candidates: ReadonlyArray<{
    role: WorkerClientRole;
    actorId: string | undefined;
    devActorId: string | undefined;
    explicitClientId: string | undefined;
    token: string | undefined;
  }>
): SupervisorConflict[] {
  const conflicts: SupervisorConflict[] = [];

  for (const dup of findDuplicateRoles(
    candidates.map((c) => ({ role: c.role, value: c.actorId }))
  )) {
    conflicts.push({
      kind: "actorId",
      roles: dup.roles,
      message: `Duplicate actorId '${dup.value}' shared by roles: ${dup.roles.join(", ")}. Each role requires a distinct actor.`,
    });
  }

  for (const dup of findDuplicateRoles(
    candidates.map((c) => ({ role: c.role, value: c.devActorId }))
  )) {
    conflicts.push({
      kind: "devActorId",
      roles: dup.roles,
      message: `Duplicate devActorId '${dup.value}' shared by roles: ${dup.roles.join(", ")}. Each role requires a distinct actor.`,
    });
  }

  for (const dup of findDuplicateRoles(
    candidates.map((c) => ({ role: c.role, value: c.explicitClientId }))
  )) {
    conflicts.push({
      kind: "clientId",
      roles: dup.roles,
      message: `Duplicate explicit clientId '${dup.value}' shared by roles: ${dup.roles.join(", ")}. Each role requires a unique clientId.`,
    });
  }

  for (const dup of findDuplicateRoles(
    candidates.map((c) => ({ role: c.role, value: c.token }))
  )) {
    conflicts.push({
      kind: "token",
      roles: dup.roles,
      message: `Roles ${dup.roles.join(", ")} share the same Bearer token. Each role must use its own distinct actor token.`,
    });
  }

  return conflicts;
}

export function validateSupervisorRoles(
  roles: readonly WorkerClientRole[],
  sharedCli: ResolveProjectzConfigCliOverrides,
  env: Record<string, string | undefined>,
  options?: ParseWorkerCliOptions
): SupervisorPreflightResult {
  const cwd = path.resolve(options?.cwd ?? process.cwd());
  const useHostHomeFallback = env === process.env;
  const knownSecrets: string[] = [];

  const roleResults: RoleValidationResult[] = [];
  const conflictCandidates: Array<{
    role: WorkerClientRole;
    actorId: string | undefined;
    devActorId: string | undefined;
    explicitClientId: string | undefined;
    token: string | undefined;
  }> = [];

  for (const role of roles) {
    const childEnv = buildScrubbedChildEnv(env, role);
    const cliForRole: ResolveProjectzConfigCliOverrides = {
      ...sharedCli,
      role,
    };
    const errors: string[] = [];
    let inspected: InspectedWorkerConfig | null = null;
    let explicitClientId: string | null = null;
    let actorId: string | undefined;
    let devActorId: string | undefined;
    let token: string | undefined;

    try {
      const resolved = resolveProjectzConfig({
        cli: {
          ...cliForRole,
          configDir: cliForRole.configDir ?? options?.configDir,
        },
        env: childEnv,
        cwd,
        useHostHomeFallback,
      });

      if (resolved.token) {
        knownSecrets.push(resolved.token);
      }
      actorId = resolved.actorId;
      devActorId = resolved.devActorId;
      explicitClientId = resolved.clientId ?? null;
      token = resolved.token;

      if (!resolved.url) {
        errors.push("Missing required url.");
      }
      if (!resolved.project) {
        errors.push("Missing required project.");
      }
      if (!resolved.token && !resolved.devActorId) {
        errors.push(
          `Missing authentication (neither token nor devActorId configured). Run 'projectz-${role} setup' or configure a token file.`
        );
      }

      try {
        inspected = inspectWorkerConfig(cliForRole, childEnv, options);
      } catch (inspectError) {
        const message =
          inspectError instanceof Error ? inspectError.message : String(inspectError);
        errors.push(redactTokens(message, knownSecrets));
      }

      if (resolved.url && resolved.project) {
        try {
          resolveWorkerClientConfig(cliForRole, childEnv, options);
        } catch (configError) {
          const message = configError instanceof Error ? configError.message : String(configError);
          const redacted = redactTokens(message, knownSecrets);
          if (!errors.includes(redacted)) {
            errors.push(redacted);
          }
        }
      }

      conflictCandidates.push({
        role,
        actorId,
        devActorId,
        explicitClientId: explicitClientId ?? undefined,
        token,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errors.push(redactTokens(message, knownSecrets));
    }

    roleResults.push({
      role,
      ok: errors.length === 0,
      inspected,
      explicitClientId,
      errors,
    });
  }

  const conflicts = collectCrossRoleConflicts(conflictCandidates);
  const ok = roleResults.every((r) => r.ok) && conflicts.length === 0;

  return {
    ok,
    roles: roleResults,
    conflicts,
  };
}

export interface SupervisorConfigReport {
  roles: WorkerClientRole[];
  configs: Record<string, InspectedWorkerConfig | null>;
  missingTokens: WorkerClientRole[];
  conflicts: SupervisorConflict[];
  errors: Array<{ role: WorkerClientRole; messages: string[] }>;
}

export function buildSupervisorConfigReport(
  preflight: SupervisorPreflightResult
): SupervisorConfigReport {
  const roles: WorkerClientRole[] = [];
  const configs: Record<string, InspectedWorkerConfig | null> = {};
  const missingTokens: WorkerClientRole[] = [];
  const errors: Array<{ role: WorkerClientRole; messages: string[] }> = [];

  for (const result of preflight.roles) {
    roles.push(result.role);
    configs[result.role] = result.inspected;
    if (result.inspected && !result.inspected.hasToken && !result.inspected.devActorId) {
      missingTokens.push(result.role);
    }
    if (result.errors.length > 0) {
      errors.push({ role: result.role, messages: [...result.errors] });
    }
  }

  return {
    roles,
    configs,
    missingTokens,
    conflicts: preflight.conflicts,
    errors,
  };
}

export function formatSupervisorConfigReport(report: SupervisorConfigReport): string {
  const sections: string[] = [];

  for (const role of report.roles) {
    const config = report.configs[role] ?? null;
    const roleErrors = report.errors.find((entry) => entry.role === role);
    const lines: string[] = [`=== [${role}] ===`];
    if (config) {
      lines.push(formatInspectedWorkerConfig(config));
    }
    if (roleErrors && roleErrors.messages.length > 0) {
      if (config) {
        lines.push("");
      }
      lines.push("Errors:");
      for (const message of roleErrors.messages) {
        lines.push(`  - ${message}`);
      }
    }
    sections.push(lines.join("\n"));
  }

  if (report.missingTokens.length > 0) {
    sections.push(
      [
        "Missing authentication:",
        ...report.missingTokens.map(
          (role) => `  - [${role}] no token or devActorId configured (run: projectz-${role} setup)`
        ),
      ].join("\n")
    );
  }

  if (report.conflicts.length > 0) {
    sections.push(
      [
        "Conflicts:",
        ...report.conflicts.map((conflict) => `  - ${conflict.message}`),
      ].join("\n")
    );
  }

  return sections.join("\n\n");
}

export function formatPreflightErrors(preflight: SupervisorPreflightResult): string {
  const lines: string[] = ["projectz-worker pre-flight validation failed:"];
  for (const result of preflight.roles) {
    if (result.errors.length === 0) {
      continue;
    }
    for (const err of result.errors) {
      lines.push(`  [${result.role}] ${err}`);
    }
  }
  for (const conflict of preflight.conflicts) {
    lines.push(`  [conflict] ${conflict.message}`);
  }
  return lines.join("\n");
}

export function computeRestartDelayMs(
  consecutiveFailures: number,
  options?: { baseMs?: number; factor?: number; capMs?: number }
): number {
  const baseMs = options?.baseMs ?? DEFAULT_RESTART_BACKOFF_BASE_MS;
  const factor = options?.factor ?? DEFAULT_RESTART_BACKOFF_FACTOR;
  const capMs = options?.capMs ?? DEFAULT_RESTART_BACKOFF_CAP_MS;
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(capMs, baseMs * factor ** exponent);
}

export interface LinePrefixWriter {
  push: (chunk: string | Buffer) => void;
  flush: () => void;
}

export function createLinePrefixWriter(
  prefix: string,
  write: (text: string) => void
): LinePrefixWriter {
  let buffer = "";

  return {
    push(chunk: string | Buffer): void {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      while (true) {
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) {
          break;
        }
        let line = buffer.slice(0, newlineIndex);
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }
        buffer = buffer.slice(newlineIndex + 1);
        write(`${prefix}${line}\n`);
      }
    },
    flush(): void {
      if (buffer.length === 0) {
        return;
      }
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      buffer = "";
      write(`${prefix}${line}\n`);
    },
  };
}

export interface SupervisorTimerHandle {
  unref?: () => void;
}

export interface SupervisorTimers {
  setTimeout: (fn: () => void, delayMs: number) => SupervisorTimerHandle;
  clearTimeout: (handle: SupervisorTimerHandle) => void;
  now: () => number;
}

export interface SupervisorChildProcess {
  pid?: number;
  stdout: Readable | null;
  stderr: Readable | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export type SupervisorSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    env: Record<string, string | undefined>;
    cwd: string;
    stdio: ["ignore", "pipe", "pipe"];
  }
) => SupervisorChildProcess;

export interface SupervisorSignalSource {
  on: (event: NodeJS.Signals, listener: () => void) => unknown;
  off: (event: NodeJS.Signals, listener: () => void) => unknown;
}

export interface SupervisorOptions {
  roles: readonly WorkerClientRole[];
  forwardedArgs: readonly string[];
  maxRestarts: number;
  once: boolean;
  dryRun: boolean;
  env: Record<string, string | undefined>;
  cwd?: string;
  distDir?: string;
  nodeExecPath?: string;
  spawn?: SupervisorSpawnFn;
  timers?: SupervisorTimers;
  stdout?: { write: (text: string) => unknown };
  stderr?: { write: (text: string) => unknown };
  signals?: SupervisorSignalSource;
  backoffBaseMs?: number;
  backoffFactor?: number;
  backoffCapMs?: number;
  uptimeResetMs?: number;
  shutdownGraceMs?: number;
}

interface RoleRuntimeState {
  role: WorkerClientRole;
  status: "pending" | "running" | "backoff" | "failed" | "exited";
  child: SupervisorChildProcess | null;
  startedAt: number | null;
  consecutiveFailures: number;
  restartTimer: SupervisorTimerHandle | null;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  stdoutWriter: LinePrefixWriter;
  stderrWriter: LinePrefixWriter;
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: {
    env: Record<string, string | undefined>;
    cwd: string;
    stdio: ["ignore", "pipe", "pipe"];
  }
): SupervisorChildProcess {
  return spawn(command, [...args], {
    env: options.env as NodeJS.ProcessEnv,
    cwd: options.cwd,
    stdio: options.stdio,
  });
}

const defaultTimers: SupervisorTimers = {
  setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export function resolveRoleBundlePath(role: WorkerClientRole, distDir?: string): string {
  const baseDir = distDir ?? path.dirname(fileURLToPath(import.meta.url));
  return path.join(baseDir, ROLE_BUNDLE_FILES[role]);
}

export function runSupervisor(options: SupervisorOptions): Promise<number> {
  const spawnFn = options.spawn ?? defaultSpawn;
  const timers = options.timers ?? defaultTimers;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const signals = options.signals ?? process;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const oneShot = options.once || options.dryRun;

  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_RESTART_BACKOFF_BASE_MS;
  const backoffFactor = options.backoffFactor ?? DEFAULT_RESTART_BACKOFF_FACTOR;
  const backoffCapMs = options.backoffCapMs ?? DEFAULT_RESTART_BACKOFF_CAP_MS;
  const uptimeResetMs = options.uptimeResetMs ?? DEFAULT_UPTIME_RESET_MS;
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;

  const writeStdout = (text: string): void => {
    stdout.write(text);
  };
  const writeStderr = (text: string): void => {
    stderr.write(text);
  };

  const roleStates: RoleRuntimeState[] = options.roles.map((role) => ({
    role,
    status: "pending",
    child: null,
    startedAt: null,
    consecutiveFailures: 0,
    restartTimer: null,
    exitCode: null,
    exitSignal: null,
    stdoutWriter: createLinePrefixWriter(`[${role}] `, writeStdout),
    stderrWriter: createLinePrefixWriter(`[${role}] `, writeStderr),
  }));

  if (roleStates.length === 0) {
    return Promise.resolve(0);
  }

  return new Promise<number>((resolve) => {
    let resolved = false;
    let shuttingDown = false;
    let shutdownSignalCount = 0;
    let shutdownKillTimer: SupervisorTimerHandle | null = null;

    const cleanupTimersAndSignals = (): void => {
      if (shutdownKillTimer !== null) {
        timers.clearTimeout(shutdownKillTimer);
        shutdownKillTimer = null;
      }
      for (const state of roleStates) {
        if (state.restartTimer !== null) {
          timers.clearTimeout(state.restartTimer);
          state.restartTimer = null;
        }
      }
      signals.off("SIGINT", onSigInt);
      signals.off("SIGTERM", onSigTerm);
    };

    const finish = (exitCode: number): void => {
      if (resolved) {
        return;
      }
      resolved = true;
      cleanupTimersAndSignals();
      resolve(exitCode);
    };

    const liveChildren = (): RoleRuntimeState[] =>
      roleStates.filter((state) => state.child !== null);

    const forceKillRemaining = (): void => {
      for (const state of liveChildren()) {
        try {
          state.child?.kill("SIGKILL");
        } catch {
          // Ignore already-exited child errors
        }
      }
    };

    const checkCompletion = (): void => {
      if (resolved) {
        return;
      }
      if (shuttingDown) {
        if (liveChildren().length === 0) {
          finish(0);
        }
        return;
      }
      if (oneShot) {
        const allFinished = roleStates.every((state) => state.status === "exited");
        if (allFinished) {
          const allOk = roleStates.every(
            (state) => state.exitCode === 0 && state.exitSignal === null
          );
          finish(allOk ? 0 : 1);
        }
        return;
      }
      const allFailed = roleStates.every((state) => state.status === "failed");
      if (allFailed) {
        finish(1);
      }
    };

    const handleShutdownSignal = (signal: NodeJS.Signals): void => {
      shutdownSignalCount += 1;
      if (shutdownSignalCount > 1) {
        writeStderr(`[supervisor] Received second ${signal}; force-killing remaining workers.\n`);
        forceKillRemaining();
        return;
      }

      shuttingDown = true;
      for (const state of roleStates) {
        if (state.restartTimer !== null) {
          timers.clearTimeout(state.restartTimer);
          state.restartTimer = null;
          state.status = "exited";
        }
      }

      const active = liveChildren();
      if (active.length === 0) {
        finish(0);
        return;
      }

      writeStderr(`[supervisor] Received ${signal}; forwarding to ${active.length} worker(s).\n`);
      for (const state of active) {
        try {
          state.child?.kill(signal);
        } catch {
          // Ignore already-exited child errors
        }
      }

      shutdownKillTimer = timers.setTimeout(() => {
        const remaining = liveChildren();
        if (remaining.length > 0) {
          writeStderr(
            `[supervisor] Drain timeout (${shutdownGraceMs}ms) reached; sending SIGKILL to ${remaining.length} worker(s).\n`
          );
          forceKillRemaining();
        }
      }, shutdownGraceMs);
    };

    const onSigInt = (): void => handleShutdownSignal("SIGINT");
    const onSigTerm = (): void => handleShutdownSignal("SIGTERM");

    signals.on("SIGINT", onSigInt);
    signals.on("SIGTERM", onSigTerm);

    const startRole = (state: RoleRuntimeState): void => {
      if (shuttingDown || resolved) {
        return;
      }
      const bundlePath = resolveRoleBundlePath(state.role, options.distDir);
      const childEnv = buildScrubbedChildEnv(options.env, state.role);
      const childArgs = [bundlePath, ...options.forwardedArgs];

      state.status = "running";
      state.startedAt = timers.now();
      state.exitCode = null;
      state.exitSignal = null;

      let handledExit = false;
      const onChildExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (handledExit) {
          return;
        }
        handledExit = true;
        state.stdoutWriter.flush();
        state.stderrWriter.flush();
        state.child = null;
        state.exitCode = code;
        state.exitSignal = signal;

        if (shuttingDown) {
          state.status = "exited";
          checkCompletion();
          return;
        }

        if (oneShot) {
          state.status = "exited";
          checkCompletion();
          return;
        }

        const uptimeMs = state.startedAt !== null ? timers.now() - state.startedAt : 0;
        if (uptimeMs >= uptimeResetMs) {
          state.consecutiveFailures = 0;
        }

        if (state.consecutiveFailures >= options.maxRestarts) {
          state.status = "failed";
          writeStderr(
            `[${state.role}] Worker exited (code=${String(code)}, signal=${String(signal)}); max restarts (${options.maxRestarts}) reached, marking failed.\n`
          );
          checkCompletion();
          return;
        }

        state.consecutiveFailures += 1;
        const delayMs = computeRestartDelayMs(state.consecutiveFailures, {
          baseMs: backoffBaseMs,
          factor: backoffFactor,
          capMs: backoffCapMs,
        });
        state.status = "backoff";
        writeStderr(
          `[${state.role}] Worker exited (code=${String(code)}, signal=${String(signal)}); restarting in ${delayMs}ms (attempt ${state.consecutiveFailures}/${options.maxRestarts}).\n`
        );
        state.restartTimer = timers.setTimeout(() => {
          state.restartTimer = null;
          startRole(state);
        }, delayMs);
      };

      let child: SupervisorChildProcess;
      try {
        child = spawnFn(nodeExecPath, childArgs, {
          env: childEnv,
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeStderr(`[${state.role}] Failed to spawn worker: ${message}\n`);
        onChildExit(1, null);
        return;
      }

      state.child = child;
      child.stdout?.setEncoding?.("utf8");
      child.stderr?.setEncoding?.("utf8");
      child.stdout?.on("data", (chunk: string | Buffer) => {
        state.stdoutWriter.push(chunk);
      });
      child.stderr?.on("data", (chunk: string | Buffer) => {
        state.stderrWriter.push(chunk);
      });
      child.on("error", (error: Error) => {
        writeStderr(`[${state.role}] Worker process error: ${error.message}\n`);
        onChildExit(1, null);
      });
      child.on("close", (code, signal) => {
        onChildExit(code, signal);
      });
    };

    for (const state of roleStates) {
      startRole(state);
    }
  });
}

export interface RunSupervisorCliDeps {
  env?: Record<string, string | undefined>;
  cwd?: string;
  distDir?: string;
  nodeExecPath?: string;
  version?: string;
  stdout?: { write: (text: string) => unknown };
  stderr?: { write: (text: string) => unknown };
  spawn?: SupervisorSpawnFn;
  timers?: SupervisorTimers;
  signals?: SupervisorSignalSource;
  commandExists?: (command: string) => boolean;
}

export async function runSupervisorCli(
  argv: readonly string[],
  deps?: RunSupervisorCliDeps
): Promise<number> {
  const env = deps?.env ?? process.env;
  const cwd = path.resolve(deps?.cwd ?? process.cwd());
  const stdout = deps?.stdout ?? process.stdout;
  const stderr = deps?.stderr ?? process.stderr;

  try {
    const parsed = parseSupervisorArgs(argv);

    if (parsed.mode === "help") {
      stdout.write(`${formatSupervisorUsage()}\n`);
      return 0;
    }
    if (parsed.mode === "version") {
      stdout.write(`${deps?.version ?? "unknown"}\n`);
      return 0;
    }

    assertSupervisorEnvAllowed(env);

    const roles = resolveSupervisorRoles(parsed.roles, parsed.sharedCli, env, {
      cwd,
      useHostHomeFallback: env === process.env,
    });

    const preflight = validateSupervisorRoles(roles, parsed.sharedCli, env, {
      cwd,
      configDir: parsed.sharedCli.configDir,
      commandExists: deps?.commandExists,
    });

    if (parsed.mode === "config") {
      const report = buildSupervisorConfigReport(preflight);
      if (parsed.json) {
        stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        stdout.write(`${formatSupervisorConfigReport(report)}\n`);
      }
      return report.errors.length > 0 ? 1 : 0;
    }

    if (!preflight.ok) {
      stderr.write(`${formatPreflightErrors(preflight)}\n`);
      return 1;
    }

    return await runSupervisor({
      roles,
      forwardedArgs: parsed.forwardedArgs,
      maxRestarts: parsed.maxRestarts,
      once: parsed.once,
      dryRun: parsed.dryRun,
      env,
      cwd,
      distDir: deps?.distDir,
      nodeExecPath: deps?.nodeExecPath,
      spawn: deps?.spawn,
      timers: deps?.timers,
      stdout,
      stderr,
      signals: deps?.signals,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`projectz-worker error: ${message}\n`);
    return 1;
  }
}
