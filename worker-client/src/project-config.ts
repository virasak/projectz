import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { HttpUrlSchema } from "../../src/domain/schemas";
import { WorkerAgentRuntimeSchema, type WorkerClientRole } from "../../src/domain/worker-protocol";

export const ProjectzHarnessSchema = z.enum(["antigravity", "claude", "codex", "grok", "all"]);
export type ProjectzHarness = z.infer<typeof ProjectzHarnessSchema>;

export const ProjectzShortRoleSchema = z.enum(["triage", "builder", "reviewer"]);
export type ProjectzShortRole = z.infer<typeof ProjectzShortRoleSchema>;

export const ProjectzSlugSchema = z
  .string()
  .trim()
  .min(1)
  .refine((v) => v !== "." && v !== ".." && /^[a-zA-Z0-9._-]+$/.test(v), "Invalid slug");

export const ProjectzActorsMapSchema = z
  .object({
    triage: z.string().trim().min(1).optional(),
    builder: z.string().trim().min(1).optional(),
    reviewer: z.string().trim().min(1).optional(),
  })
  .strict();
export type ProjectzActorsMap = z.infer<typeof ProjectzActorsMapSchema>;

export const ProjectzDaemonOptionsSchema = z
  .object({
    runtime: WorkerAgentRuntimeSchema.optional(),
    agentBin: z.string().trim().min(1).optional(),
    agentArgs: z.array(z.string()).optional(),
    customCmd: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    effort: z.string().trim().min(1).optional(),
    lane: z.string().trim().min(1).max(80).optional(),
    baseBranch: z.string().trim().min(1).max(120).optional(),
    skill: z.string().trim().min(1).optional(),
    skillPath: z.string().trim().min(1).optional(),
    mcpServer: z.string().trim().min(1).max(120).optional(),
    worktreeDir: z.string().trim().min(1).optional(),
    maxConcurrency: z.number().int().min(1).max(16).optional(),
    claimMode: z.enum(["client", "agent"]).optional(),
    leaseTtlSeconds: z.number().int().min(30).max(3600).optional(),
    pollFallbackMs: z.number().int().min(0).optional(),
    clientId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9._:-]{2,80}$/)
      .optional(),
    name: z.string().trim().min(1).max(120).optional(),
    hostname: z.string().trim().min(1).max(120).optional(),
    reviewFocus: z.string().trim().min(1).max(60).optional(),
    isAdvisory: z.boolean().optional(),
    actor: z.string().trim().min(1).optional(),
    devActorId: z.string().trim().min(1).optional(),
  })
  .strict();
export type ProjectzDaemonOptions = z.infer<typeof ProjectzDaemonOptionsSchema>;

export const ProjectzGlobalDaemonOptionsSchema = ProjectzDaemonOptionsSchema.extend({
  token: z.string().trim().min(1).optional(),
}).strict();
export type ProjectzGlobalDaemonOptions = z.infer<typeof ProjectzGlobalDaemonOptionsSchema>;

const ProjectzBaseConfigShape = {
  url: HttpUrlSchema.transform((v) => v.replace(/\/+$/, "")).optional(),
  project: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).optional(),
  projectKey: z.string().trim().min(1).optional(),
  repoId: z.string().trim().min(1).optional(),
  slug: ProjectzSlugSchema.optional(),
  tokenFile: z.string().trim().min(1).optional(),
  harness: ProjectzHarnessSchema.optional(),
  serverPrefix: ProjectzSlugSchema.optional(),
  roles: z.array(ProjectzShortRoleSchema).min(1).optional(),
  actors: ProjectzActorsMapSchema.optional(),
  ...ProjectzDaemonOptionsSchema.shape,
};

export const ProjectzProjectFileConfigSchema = z
  .object({
    ...ProjectzBaseConfigShape,
    builder: ProjectzDaemonOptionsSchema.optional(),
    reviewer: ProjectzDaemonOptionsSchema.optional(),
    pm: ProjectzDaemonOptionsSchema.optional(),
  })
  .strict();
export type ProjectzProjectFileConfig = z.infer<typeof ProjectzProjectFileConfigSchema>;

export const ProjectzGlobalProjectEntrySchema = z
  .object({
    ...ProjectzBaseConfigShape,
    token: z.string().trim().min(1).optional(),
    builder: ProjectzGlobalDaemonOptionsSchema.optional(),
    reviewer: ProjectzGlobalDaemonOptionsSchema.optional(),
    pm: ProjectzGlobalDaemonOptionsSchema.optional(),
  })
  .strict();
export type ProjectzGlobalProjectEntry = z.infer<typeof ProjectzGlobalProjectEntrySchema>;

export const ProjectzGlobalFileConfigSchema = ProjectzGlobalProjectEntrySchema.extend({
  projects: z.record(z.string(), ProjectzGlobalProjectEntrySchema).optional(),
}).strict();
export type ProjectzGlobalFileConfig = z.infer<typeof ProjectzGlobalFileConfigSchema>;

export const ProjectzTokenActorSchema = z.object({
  id: z.string().trim().min(1).optional(),
  displayName: z.string().trim().min(1).optional(),
  role: z.string().trim().min(1).optional(),
  scopes: z.array(z.string()).optional(),
  token: z.string().trim().min(1).optional(),
});
export type ProjectzTokenActor = z.infer<typeof ProjectzTokenActorSchema>;

export const ProjectzTokensFileSchema = z.object({
  baseUrl: HttpUrlSchema.transform((v) => v.replace(/\/+$/, "")).optional(),
  mcpEndpoint: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).optional(),
  repoId: z.string().trim().min(1).optional(),
  actors: z.record(z.string(), ProjectzTokenActorSchema).optional(),
});
export type ProjectzTokensFile = z.infer<typeof ProjectzTokensFileSchema>;

export interface ProjectFilesDiscovery {
  projectRoot?: string;
  gitRoot?: string;
  projectJsonPath?: string;
  orchestratePath?: string;
}

export interface ParsedOrchestrateMarkdown {
  url?: string;
  projectId?: string;
  projectKey?: string;
  slug?: string;
  baseBranch?: string;
  mcpServers?: {
    triage?: string;
    builder?: string;
    reviewer?: string;
  };
  serverPrefix?: string;
}

export interface TokenProfile {
  slug?: string;
  filePath: string;
  data: ProjectzTokensFile;
}

export interface SelectedRoleToken {
  actorId: string;
  token: string;
}

export interface ResolveProjectzConfigCliOverrides {
  url?: string;
  project?: string;
  token?: string;
  tokenFile?: string;
  slug?: string;
  configDir?: string;
  configFile?: string;
  actor?: string;
  devActorId?: string;
  clientId?: string;
  name?: string;
  hostname?: string;
  lane?: string;
  role?: string;
  reviewFocus?: string;
  isAdvisory?: boolean;
  baseBranch?: string;
  runtime?: string;
  agentBin?: string;
  agentArgs?: readonly string[];
  customCmd?: string;
  model?: string;
  effort?: string;
  skill?: string;
  skillPath?: string;
  mcpServer?: string;
  repoDir?: string;
  worktreeDir?: string;
  maxConcurrency?: number;
  claimMode?: string;
  leaseTtlSeconds?: number;
  pollFallbackMs?: number;
  once?: boolean;
  dryRun?: boolean;
}

export interface ResolveProjectzConfigInput {
  cli?: ResolveProjectzConfigCliOverrides;
  env?: Record<string, string | undefined>;
  cwd?: string;
  useHostHomeFallback?: boolean;
  failOnMissingCliSlugTokenFile?: boolean;
}

export interface ResolvedProjectzConfig {
  cwd: string;
  homeDir?: string;
  configDir?: string;
  globalConfigPath?: string;
  configFilePath?: string;
  repoDir: string;
  projectFiles: ProjectFilesDiscovery;
  projectConfig?: ProjectzProjectFileConfig;
  orchestrate?: ParsedOrchestrateMarkdown;
  globalConfig?: ProjectzGlobalFileConfig;
  matchedGlobalProjectKey?: string;
  tokenProfile?: TokenProfile;
  tokenMatchesOrigin: boolean;
  slug?: string;
  harness?: ProjectzHarness;
  serverPrefix?: string;
  roles?: ProjectzShortRole[];
  repoId?: string;
  projectId?: string;
  projectKey?: string;
  actorId?: string;
  mcpServers?: {
    triage?: string;
    builder?: string;
    reviewer?: string;
  };
  url?: string;
  project?: string;
  token?: string;
  devActorId?: string;
  clientId?: string;
  name?: string;
  hostname?: string;
  lane?: string;
  role: string;
  reviewFocus?: string;
  isAdvisory?: boolean;
  baseBranch?: string;
  runtime?: string;
  builderRuntime?: string;
  reviewerRuntime?: string;
  pmRuntime?: string;
  agentBin?: string;
  agentArgs: string[];
  customCmd?: string;
  model?: string;
  effort?: string;
  skill?: string;
  skillPath?: string;
  mcpServer?: string;
  worktreeDir?: string;
  maxConcurrency?: number;
  claimMode?: string;
  leaseTtlSeconds?: number;
  pollFallbackMs?: number;
  once: boolean;
  dryRun: boolean;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`)
    .join("; ");
}

function readJsonFile(filePath: string): unknown {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read config file ${filePath}: ${message}`);
  }
  try {
    return JSON.parse(content);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${filePath}: ${message}`);
  }
}

function parseStrictIntEnv(raw: string, varName: string): number {
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Invalid integer for ${varName}: '${raw}'`);
  }
  return Number.parseInt(raw.trim(), 10);
}

function parseBooleanEnv(raw: string, varName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new Error(`Invalid boolean for ${varName}: '${raw}'`);
}

function normalizeUrl(rawUrl: string | undefined): string | undefined {
  const cleaned = nonEmpty(rawUrl);
  return cleaned ? cleaned.replace(/\/+$/, "") : undefined;
}

export function expandHomePath(rawPath: string, homeDir?: string): string {
  if (!homeDir) {
    return rawPath;
  }
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export function resolvePathFromBase(rawPath: string, baseDir: string, homeDir?: string): string {
  const expanded = expandHomePath(rawPath, homeDir);
  return path.resolve(baseDir, expanded);
}

export function resolveHomeDir(
  env: Record<string, string | undefined>,
  useHostHomeFallback: boolean
): string | undefined {
  return nonEmpty(env.HOME) ?? (useHostHomeFallback ? nonEmpty(os.homedir()) : undefined);
}

export function resolveConfigDir(
  env: Record<string, string | undefined>,
  explicitConfigDir: string | undefined,
  useHostHomeFallback: boolean,
  cwd: string
): string | undefined {
  const homeDir = resolveHomeDir(env, useHostHomeFallback);
  const rawExplicit = nonEmpty(explicitConfigDir);
  if (rawExplicit !== undefined) {
    return resolvePathFromBase(rawExplicit, cwd, homeDir);
  }
  const rawEnv = nonEmpty(env.PROJECTZ_CONFIG_DIR);
  if (rawEnv !== undefined) {
    return resolvePathFromBase(rawEnv, cwd, homeDir);
  }
  return homeDir ? path.join(homeDir, ".config", "projectz") : undefined;
}

export function findProjectFiles(startDir: string): ProjectFilesDiscovery {
  let dir = path.resolve(startDir);
  while (true) {
    const dotProjectz = path.join(dir, ".projectz.json");
    const agentProjectz = path.join(dir, ".agent", "projectz.json");
    const orchestrate = path.join(dir, ".agent", "orchestrate.md");

    const hasDotProjectz = isExistingFile(dotProjectz);
    const hasAgentProjectz = isExistingFile(agentProjectz);
    const hasOrchestrate = isExistingFile(orchestrate);

    if (hasDotProjectz || hasAgentProjectz || hasOrchestrate) {
      return {
        projectRoot: dir,
        projectJsonPath: hasDotProjectz
          ? dotProjectz
          : hasAgentProjectz
            ? agentProjectz
            : undefined,
        orchestratePath: hasOrchestrate ? orchestrate : undefined,
      };
    }

    if (existsSync(path.join(dir, ".git"))) {
      return { gitRoot: dir };
    }

    const parent = path.dirname(dir);
    if (parent === dir) {
      return {};
    }
    dir = parent;
  }
}

function cleanMarkdownValue(raw: string): string | undefined {
  let value = raw.trim();
  if (value.startsWith("`") && value.endsWith("`") && value.length >= 2) {
    value = value.slice(1, -1).trim();
  }
  if (value.length === 0 || value.includes("<") || value.includes(">")) {
    return undefined;
  }
  return value;
}

function inferServerPrefix(mcpServers: {
  triage?: string;
  builder?: string;
  reviewer?: string;
}): string | undefined {
  const prefixes: string[] = [];
  const entries: Array<[ProjectzShortRole, string | undefined]> = [
    ["triage", mcpServers.triage],
    ["builder", mcpServers.builder],
    ["reviewer", mcpServers.reviewer],
  ];
  for (const [role, serverName] of entries) {
    if (serverName === undefined) {
      continue;
    }
    const suffix = `-${role}`;
    if (!serverName.endsWith(suffix) || serverName.length <= suffix.length) {
      return undefined;
    }
    prefixes.push(serverName.slice(0, -suffix.length));
  }
  const firstPrefix = prefixes[0];
  if (firstPrefix === undefined) {
    return undefined;
  }
  return prefixes.every((prefix) => prefix === firstPrefix) ? firstPrefix : undefined;
}

export function parseOrchestrateMarkdown(content: string): ParsedOrchestrateMarkdown {
  const result: ParsedOrchestrateMarkdown = {};
  const mcpServers: { triage?: string; builder?: string; reviewer?: string } = {};
  let inFence = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed.startsWith("-")) {
      continue;
    }

    const urlMatch = /^-\s*Projectz\s+URL\s*:\s*(.+)$/i.exec(trimmed);
    if (urlMatch?.[1] !== undefined) {
      const value = cleanMarkdownValue(urlMatch[1]);
      if (value && /^https?:\/\/\S+$/i.test(value)) {
        result.url = value.replace(/\/+$/, "");
      }
      continue;
    }

    const projectIdMatch = /^-\s*Projectz\s+project\s+ID\s*:\s*(.+)$/i.exec(trimmed);
    if (projectIdMatch?.[1] !== undefined) {
      const value = cleanMarkdownValue(projectIdMatch[1]);
      if (value) {
        result.projectId = value;
      }
      continue;
    }

    const projectKeyMatch = /^-\s*Projectz\s+project\s+key\s*:\s*(.+)$/i.exec(trimmed);
    if (projectKeyMatch?.[1] !== undefined) {
      const value = cleanMarkdownValue(projectKeyMatch[1]);
      if (value) {
        result.projectKey = value;
      }
      continue;
    }

    const slugMatch = /^-\s*Projectz\s+slug\s*:\s*(.+)$/i.exec(trimmed);
    if (slugMatch?.[1] !== undefined) {
      const value = cleanMarkdownValue(slugMatch[1]);
      if (value) {
        const parsedSlug = ProjectzSlugSchema.safeParse(value);
        if (parsedSlug.success) {
          result.slug = parsedSlug.data;
        }
      }
      continue;
    }

    const branchMatch = /^-\s*Default\s+branch\s*:\s*(.+)$/i.exec(trimmed);
    if (branchMatch?.[1] !== undefined) {
      const value = cleanMarkdownValue(branchMatch[1]);
      if (value) {
        result.baseBranch = value;
      }
      continue;
    }

    const roleServerMatch =
      /^-\s*`([^`\n]+)`\s*\([^)]*`(triage|builder|reviewer)_agent`(?:\s+role)?\)/.exec(trimmed);
    if (roleServerMatch?.[1] !== undefined && roleServerMatch[2] !== undefined) {
      const candidateServer = cleanMarkdownValue(roleServerMatch[1]);
      const role = ProjectzShortRoleSchema.safeParse(roleServerMatch[2]);
      if (candidateServer && role.success) {
        const validServer = ProjectzSlugSchema.safeParse(candidateServer);
        if (validServer.success) {
          mcpServers[role.data] = validServer.data;
        }
      }
    }
  }

  if (
    mcpServers.triage !== undefined ||
    mcpServers.builder !== undefined ||
    mcpServers.reviewer !== undefined
  ) {
    result.mcpServers = mcpServers;
    const inferredPrefix = inferServerPrefix(mcpServers);
    if (inferredPrefix !== undefined) {
      result.serverPrefix = inferredPrefix;
    }
  }

  return result;
}

function assertNoRepoPlaintextToken(raw: unknown, filePath: string): void {
  if (!isPlainObject(raw)) {
    return;
  }
  const hasTopLevelToken = "token" in raw;
  const hasBuilderToken = isPlainObject(raw.builder) && "token" in raw.builder;
  const hasReviewerToken = isPlainObject(raw.reviewer) && "token" in raw.reviewer;
  const hasPmToken = isPlainObject(raw.pm) && "token" in raw.pm;
  if (hasTopLevelToken || hasBuilderToken || hasReviewerToken || hasPmToken) {
    throw new Error(
      `Plaintext "token" is not allowed in repository config (${filePath}). Store tokens in ~/.config/projectz/<slug>-tokens.json or ~/.config/projectz/config.json instead.`
    );
  }
}

export function loadProjectFileConfig(filePath: string): ProjectzProjectFileConfig {
  const raw = readJsonFile(filePath);
  assertNoRepoPlaintextToken(raw, filePath);
  const parsed = ProjectzProjectFileConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid repository config in ${filePath}: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

export function loadExplicitGlobalFileConfig(filePath: string): ProjectzGlobalFileConfig {
  if (!isExistingFile(filePath)) {
    throw new Error(`Config file not found: ${filePath}`);
  }
  const raw = readJsonFile(filePath);
  const parsed = ProjectzGlobalFileConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid config file ${filePath}: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

export function loadGlobalFileConfig(configDir: string): ProjectzGlobalFileConfig | undefined {
  const filePath = path.join(configDir, "config.json");
  if (!isExistingFile(filePath)) {
    return undefined;
  }
  const raw = readJsonFile(filePath);
  const parsed = ProjectzGlobalFileConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid global config in ${filePath}: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

export function loadTokensFile(filePath: string, slug?: string): TokenProfile {
  const raw = readJsonFile(filePath);
  const parsed = ProjectzTokensFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid tokens file ${filePath}: ${formatZodIssues(parsed.error)}`);
  }
  return {
    slug,
    filePath,
    data: parsed.data,
  };
}

export function listTokenProfiles(configDir: string): TokenProfile[] {
  if (!existsSync(configDir)) {
    return [];
  }
  let entries: string[];
  try {
    entries = readdirSync(configDir);
  } catch {
    return [];
  }

  const profiles: TokenProfile[] = [];
  const tokenFiles = entries.filter((name) => name.endsWith("-tokens.json")).sort();
  for (const fileName of tokenFiles) {
    const slug = fileName.slice(0, -"-tokens.json".length);
    const parsedSlug = ProjectzSlugSchema.safeParse(slug);
    if (!parsedSlug.success) {
      continue;
    }
    const filePath = path.join(configDir, fileName);
    if (!isExistingFile(filePath)) {
      continue;
    }
    try {
      profiles.push(loadTokensFile(filePath, parsedSlug.data));
    } catch {
      // Passive auto-discovery skips unreadable or invalid token files.
    }
  }
  return profiles;
}

export function selectRoleTokenFromProfile(
  profile: TokenProfile,
  role: WorkerClientRole,
  preferredActorId?: string
): SelectedRoleToken {
  const expectedActorRole =
    role === "pm" ? "triage_agent" : role === "reviewer" ? "reviewer_agent" : "builder_agent";
  const actors = profile.data.actors ?? {};

  if (preferredActorId !== undefined) {
    const entry = actors[preferredActorId];
    const token = nonEmpty(entry?.token);
    if (!entry || !token) {
      throw new Error(
        `Actor '${preferredActorId}' with a valid token was not found in ${profile.filePath}`
      );
    }
    if (entry.role !== undefined && entry.role !== expectedActorRole) {
      throw new Error(
        `Actor '${preferredActorId}' in ${profile.filePath} has role '${entry.role}', expected '${expectedActorRole}'`
      );
    }
    return { actorId: preferredActorId, token };
  }

  if (profile.slug !== undefined) {
    const conventionId = `${profile.slug}-${role === "pm" ? "triage" : role}`;
    const conventionEntry = actors[conventionId];
    const conventionToken = nonEmpty(conventionEntry?.token);
    if (
      conventionEntry &&
      conventionToken &&
      (conventionEntry.role === undefined || conventionEntry.role === expectedActorRole)
    ) {
      return { actorId: conventionId, token: conventionToken };
    }
  }

  const matches: SelectedRoleToken[] = [];
  for (const [actorId, entry] of Object.entries(actors)) {
    const token = nonEmpty(entry.token);
    if (entry.role === expectedActorRole && token !== undefined) {
      matches.push({ actorId, token });
    }
  }

  if (matches.length === 1 && matches[0] !== undefined) {
    return matches[0];
  }
  if (matches.length > 1) {
    const roleFlag =
      role === "pm" ? "pm.actor" : role === "reviewer" ? "reviewer.actor" : "builder.actor";
    throw new Error(
      `Multiple ${expectedActorRole} actors found in ${profile.filePath} (${matches.map((m) => m.actorId).join(", ")}). Pass --actor <id> or configure ${roleFlag}.`
    );
  }

  throw new Error(
    `Token file ${profile.filePath} does not contain a valid ${expectedActorRole} token`
  );
}

function tryRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function looksLikePathKey(key: string): boolean {
  return (
    key === "~" ||
    key.startsWith("~/") ||
    key.startsWith("/") ||
    key.startsWith("./") ||
    key.startsWith("../") ||
    key.includes(path.sep)
  );
}

interface GlobalMatchCriteria {
  repoPaths: readonly string[];
  projectId?: string;
  projectKey?: string;
  project?: string;
  slug?: string;
}

function matchGlobalProjectEntry(
  globalConfig: ProjectzGlobalFileConfig | undefined,
  criteria: GlobalMatchCriteria,
  baseDir: string | undefined,
  homeDir: string | undefined
): { key: string; entry: ProjectzGlobalProjectEntry } | undefined {
  const projects = globalConfig?.projects;
  if (!projects || !baseDir) {
    return undefined;
  }

  const normalizedRepoPaths = new Set<string>();
  for (const repoPath of criteria.repoPaths) {
    normalizedRepoPaths.add(path.resolve(repoPath));
    normalizedRepoPaths.add(tryRealpath(repoPath));
  }

  const entries = Object.entries(projects);
  for (const [key, entry] of entries) {
    if (!looksLikePathKey(key)) {
      continue;
    }
    const resolvedKey = resolvePathFromBase(key, baseDir, homeDir);
    if (normalizedRepoPaths.has(resolvedKey) || normalizedRepoPaths.has(tryRealpath(resolvedKey))) {
      return { key, entry };
    }
  }

  const keyCandidates = [
    criteria.projectId,
    criteria.projectKey,
    criteria.project,
    criteria.slug,
  ].filter((value): value is string => value !== undefined);

  for (const candidateKey of keyCandidates) {
    const direct = projects[candidateKey];
    if (direct !== undefined) {
      return { key: candidateKey, entry: direct };
    }
  }

  for (const [key, entry] of entries) {
    if (criteria.projectId !== undefined && entry.projectId === criteria.projectId) {
      return { key, entry };
    }
  }
  for (const [key, entry] of entries) {
    if (criteria.projectKey !== undefined && entry.projectKey === criteria.projectKey) {
      return { key, entry };
    }
  }
  for (const [key, entry] of entries) {
    if (criteria.project !== undefined && entry.project === criteria.project) {
      return { key, entry };
    }
  }
  for (const [key, entry] of entries) {
    if (criteria.slug !== undefined && entry.slug === criteria.slug) {
      return { key, entry };
    }
  }

  return undefined;
}

function autoDiscoverTokenProfile(
  configDir: string | undefined,
  knownUrl: string | undefined,
  targetProjectId: string | undefined
): TokenProfile | undefined {
  if (!configDir) {
    return undefined;
  }
  const candidates = listTokenProfiles(configDir);
  if (candidates.length === 0) {
    return undefined;
  }

  const compatible = candidates.filter(
    (candidate) =>
      knownUrl === undefined ||
      candidate.data.baseUrl === undefined ||
      candidate.data.baseUrl === knownUrl
  );

  if (targetProjectId !== undefined) {
    const byProject = compatible.filter(
      (candidate) => candidate.data.projectId === targetProjectId
    );
    if (byProject.length === 1) {
      return byProject[0];
    }
    if (byProject.length > 1) {
      throw new Error(
        `Multiple token files in ${configDir} match projectId '${targetProjectId}': ${byProject.map((m) => m.slug ?? path.basename(m.filePath)).join(", ")}. Pass --slug <slug> or set slug in config.`
      );
    }
  }

  if (knownUrl !== undefined) {
    const byUrl = compatible.filter((candidate) => candidate.data.baseUrl === knownUrl);
    if (byUrl.length === 1) {
      return byUrl[0];
    }
    if (byUrl.length > 1) {
      throw new Error(
        `Multiple token files in ${configDir} match URL '${knownUrl}': ${byUrl.map((m) => m.slug ?? path.basename(m.filePath)).join(", ")}. Pass --slug <slug> or set slug in config.`
      );
    }
  }

  if (knownUrl === undefined && targetProjectId === undefined && compatible.length === 1) {
    return compatible[0];
  }

  return undefined;
}

function pickFirst<T>(...values: Array<T | undefined>): T | undefined {
  for (const value of values) {
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

interface ScopedConfigView {
  entry?: ProjectzGlobalProjectEntry | ProjectzProjectFileConfig;
  roleOptions?: ProjectzGlobalDaemonOptions | ProjectzDaemonOptions;
  baseDir?: string;
}

function makeScopedView(
  entry: ProjectzGlobalProjectEntry | ProjectzProjectFileConfig | undefined,
  roleKey: "builder" | "reviewer" | "pm",
  baseDir: string | undefined
): ScopedConfigView {
  if (!entry) {
    return {};
  }
  return {
    entry,
    roleOptions:
      roleKey === "pm" ? entry.pm : roleKey === "reviewer" ? entry.reviewer : entry.builder,
    baseDir,
  };
}

function resolveOptionPath(
  rawPath: string | undefined,
  baseDir: string | undefined,
  homeDir: string | undefined
): string | undefined {
  const cleaned = nonEmpty(rawPath);
  if (cleaned === undefined || baseDir === undefined) {
    return undefined;
  }
  return resolvePathFromBase(cleaned, baseDir, homeDir);
}

function resolveLayerMcpServer(
  view: ScopedConfigView,
  shortRole: "builder" | "reviewer" | "pm"
): string | undefined {
  const explicit = nonEmpty(view.roleOptions?.mcpServer) ?? nonEmpty(view.entry?.mcpServer);
  if (explicit !== undefined) {
    return explicit;
  }
  const prefix = nonEmpty(view.entry?.serverPrefix);
  if (prefix === undefined) {
    return undefined;
  }
  const serverSuffix = shortRole === "pm" ? "triage" : shortRole;
  return `${prefix}-${serverSuffix}`;
}

function resolveLayerToken(view: ScopedConfigView): string | undefined {
  if (!view.entry) {
    return undefined;
  }
  const roleToken =
    view.roleOptions && "token" in view.roleOptions ? nonEmpty(view.roleOptions.token) : undefined;
  if (roleToken !== undefined) {
    return roleToken;
  }
  return "token" in view.entry ? nonEmpty(view.entry.token) : undefined;
}

function resolveLayerActor(
  view: ScopedConfigView,
  shortRole: "builder" | "reviewer" | "pm"
): string | undefined {
  const actorKey = shortRole === "pm" ? "triage" : shortRole;
  return (
    nonEmpty(view.entry?.actors?.[actorKey]) ??
    nonEmpty(view.roleOptions?.actor) ??
    nonEmpty(view.entry?.actor)
  );
}

function resolveTokenFileForSlug(
  slug: string,
  configDir: string | undefined,
  required: boolean
): TokenProfile | undefined {
  if (!configDir) {
    if (required) {
      throw new Error(
        `Cannot resolve token file for slug '${slug}': no config directory (set --config-dir, PROJECTZ_CONFIG_DIR, or HOME).`
      );
    }
    return undefined;
  }
  const expectedPath = path.join(configDir, `${slug}-tokens.json`);
  if (!isExistingFile(expectedPath)) {
    if (required) {
      throw new Error(`Token file not found for slug '${slug}': ${expectedPath}`);
    }
    return undefined;
  }
  return loadTokensFile(expectedPath, slug);
}

function resolveExplicitTokenFile(filePath: string): TokenProfile {
  if (!isExistingFile(filePath)) {
    throw new Error(`Token file not found: ${filePath}`);
  }
  const baseName = path.basename(filePath);
  const slugCandidate = baseName.endsWith("-tokens.json")
    ? baseName.slice(0, -"-tokens.json".length)
    : undefined;
  const parsedSlug = slugCandidate ? ProjectzSlugSchema.safeParse(slugCandidate) : undefined;
  return loadTokensFile(filePath, parsedSlug?.success ? parsedSlug.data : undefined);
}

export function resolveProjectzConfig(input: ResolveProjectzConfigInput): ResolvedProjectzConfig {
  const cli = input.cli ?? {};
  const env = input.env ?? {};
  const cwd = path.resolve(input.cwd ?? process.cwd());
  const useHostHomeFallback = input.useHostHomeFallback ?? true;

  const homeDir = resolveHomeDir(env, useHostHomeFallback);
  const configDir = resolveConfigDir(env, cli.configDir, useHostHomeFallback, cwd);

  const explicitRepoDirRaw = nonEmpty(cli.repoDir) ?? nonEmpty(env.PROJECTZ_REPO_DIR);
  const startDir =
    explicitRepoDirRaw !== undefined ? resolvePathFromBase(explicitRepoDirRaw, cwd, homeDir) : cwd;
  const projectFiles = findProjectFiles(startDir);
  const repoDir =
    explicitRepoDirRaw !== undefined
      ? startDir
      : (projectFiles.projectRoot ?? projectFiles.gitRoot ?? startDir);

  const projectConfig = projectFiles.projectJsonPath
    ? loadProjectFileConfig(projectFiles.projectJsonPath)
    : undefined;
  const orchestrate = projectFiles.orchestratePath
    ? parseOrchestrateMarkdown(readFileSync(projectFiles.orchestratePath, "utf8"))
    : undefined;
  let explicitConfigFileRaw: string | undefined;
  if (cli.configFile !== undefined) {
    const trimmed = cli.configFile.trim();
    if (trimmed.length === 0) {
      throw new Error("--config path must not be empty");
    }
    explicitConfigFileRaw = trimmed;
  } else if (env.PROJECTZ_CONFIG_FILE !== undefined) {
    const trimmed = env.PROJECTZ_CONFIG_FILE.trim();
    if (trimmed.length === 0) {
      throw new Error("PROJECTZ_CONFIG_FILE must not be empty");
    }
    explicitConfigFileRaw = trimmed;
  }
  const explicitConfigFilePath =
    explicitConfigFileRaw !== undefined
      ? resolvePathFromBase(explicitConfigFileRaw, cwd, homeDir)
      : undefined;
  const globalConfig =
    explicitConfigFilePath !== undefined
      ? loadExplicitGlobalFileConfig(explicitConfigFilePath)
      : configDir
        ? loadGlobalFileConfig(configDir)
        : undefined;
  const globalConfigBaseDir =
    explicitConfigFilePath !== undefined ? path.dirname(explicitConfigFilePath) : configDir;
  const resolvedGlobalConfigPath =
    explicitConfigFilePath !== undefined
      ? explicitConfigFilePath
      : globalConfig !== undefined && configDir !== undefined
        ? path.join(configDir, "config.json")
        : undefined;

  const cliRole = nonEmpty(cli.role);
  const envRole = nonEmpty(env.PROJECTZ_ROLE) ?? nonEmpty(env.PROJECTZ_DEFAULT_ROLE);
  const resolvedRoleRaw = cliRole ?? envRole ?? "builder";
  const effectiveShortRole: "builder" | "reviewer" | "pm" =
    resolvedRoleRaw === "pm" ? "pm" : resolvedRoleRaw === "reviewer" ? "reviewer" : "builder";
  const roleKey: "builder" | "reviewer" | "pm" = effectiveShortRole;

  const cliToken = nonEmpty(cli.token);
  const envToken = nonEmpty(env.PROJECTZ_TOKEN);
  const cliTokenFileRaw = nonEmpty(cli.tokenFile);
  const envTokenFileRaw = nonEmpty(env.PROJECTZ_TOKEN_FILE);
  const cliSlugRaw = nonEmpty(cli.slug);
  const envSlugRaw = nonEmpty(env.PROJECTZ_SLUG);

  if (cliSlugRaw !== undefined) {
    const parsedSlug = ProjectzSlugSchema.safeParse(cliSlugRaw);
    if (!parsedSlug.success) {
      throw new Error(`Invalid slug for --slug: '${cliSlugRaw}'`);
    }
  }
  if (envSlugRaw !== undefined) {
    const parsedSlug = ProjectzSlugSchema.safeParse(envSlugRaw);
    if (!parsedSlug.success) {
      throw new Error(`Invalid slug for PROJECTZ_SLUG: '${envSlugRaw}'`);
    }
  }

  const cliDevActorId = nonEmpty(cli.devActorId);
  const envDevActorId = nonEmpty(env.PROJECTZ_DEV_ACTOR_ID);

  // Preliminary token profile lookup when CLI/env or repo config points directly to a token source
  // so its projectId/slug can participate in globalConfig.projects matching.
  let preliminaryTokenProfile: TokenProfile | undefined;
  if (cliTokenFileRaw !== undefined) {
    preliminaryTokenProfile = resolveExplicitTokenFile(
      resolvePathFromBase(cliTokenFileRaw, cwd, homeDir)
    );
  } else if (cliSlugRaw === undefined && envTokenFileRaw !== undefined) {
    preliminaryTokenProfile = resolveExplicitTokenFile(
      resolvePathFromBase(envTokenFileRaw, cwd, homeDir)
    );
  } else {
    const preliminarySlug = cliSlugRaw ?? envSlugRaw ?? projectConfig?.slug ?? orchestrate?.slug;
    if (preliminarySlug !== undefined && configDir !== undefined) {
      const candidatePath = path.join(configDir, `${preliminarySlug}-tokens.json`);
      if (isExistingFile(candidatePath)) {
        preliminaryTokenProfile = loadTokensFile(candidatePath, preliminarySlug);
      }
    }
  }

  const cliProject = nonEmpty(cli.project);
  const envProject = nonEmpty(env.PROJECTZ_PROJECT);
  const matchedGlobal = matchGlobalProjectEntry(
    globalConfig,
    {
      repoPaths: [repoDir, projectFiles.projectRoot, projectFiles.gitRoot].filter(
        (p): p is string => p !== undefined
      ),
      projectId: pickFirst(
        preliminaryTokenProfile?.data.projectId,
        projectConfig?.projectId,
        orchestrate?.projectId
      ),
      projectKey: pickFirst(projectConfig?.projectKey, orchestrate?.projectKey),
      project: pickFirst(cliProject, envProject, projectConfig?.project),
      slug: pickFirst(cliSlugRaw, envSlugRaw, projectConfig?.slug, orchestrate?.slug),
    },
    globalConfigBaseDir,
    homeDir
  );

  const globalProjectView = makeScopedView(matchedGlobal?.entry, roleKey, globalConfigBaseDir);
  const projectJsonView = makeScopedView(projectConfig, roleKey, projectFiles.projectRoot);
  const globalDefaultsView = makeScopedView(globalConfig, roleKey, globalConfigBaseDir);

  const preliminaryDevActorId = pickFirst(
    cliDevActorId,
    envDevActorId,
    nonEmpty(globalProjectView.roleOptions?.devActorId),
    nonEmpty(globalProjectView.entry?.devActorId),
    nonEmpty(projectJsonView.roleOptions?.devActorId),
    nonEmpty(projectJsonView.entry?.devActorId),
    nonEmpty(globalDefaultsView.roleOptions?.devActorId),
    nonEmpty(globalDefaultsView.entry?.devActorId)
  );

  const hasExplicitToken = (cliToken ?? envToken) !== undefined;
  const requireCliSlugFile =
    input.failOnMissingCliSlugTokenFile !== false &&
    !hasExplicitToken &&
    preliminaryDevActorId === undefined;

  const cliOrEnvUrl = pickFirst(normalizeUrl(cli.url), normalizeUrl(env.PROJECTZ_URL));
  const knownUrlForDiscovery = pickFirst(
    cliOrEnvUrl,
    globalProjectView.entry?.url,
    projectJsonView.entry?.url,
    orchestrate?.url,
    globalDefaultsView.entry?.url
  );

  const cliOrEnvProject = pickFirst(cliProject, envProject);
  const repoProjectIdCandidates = new Set(
    [
      globalProjectView.entry?.projectId,
      globalProjectView.entry?.projectKey,
      globalProjectView.entry?.project,
      projectJsonView.entry?.projectId,
      projectJsonView.entry?.projectKey,
      projectJsonView.entry?.project,
      orchestrate?.projectId,
      orchestrate?.projectKey,
    ].filter((value): value is string => value !== undefined)
  );
  const targetProjectIdForDiscovery =
    cliOrEnvProject !== undefined && !repoProjectIdCandidates.has(cliOrEnvProject)
      ? cliOrEnvProject
      : pickFirst(
          globalProjectView.entry?.projectId,
          projectJsonView.entry?.projectId,
          orchestrate?.projectId,
          globalDefaultsView.entry?.projectId,
          cliOrEnvProject
        );

  type TokenSourceLayer =
    | "cli_env"
    | "global_project"
    | "project_json"
    | "orchestrate"
    | "global_defaults"
    | "auto";

  let tokenProfile: TokenProfile | undefined;
  let tokenSourceLayer: TokenSourceLayer = "auto";
  if (cliTokenFileRaw !== undefined) {
    tokenProfile = resolveExplicitTokenFile(resolvePathFromBase(cliTokenFileRaw, cwd, homeDir));
    tokenSourceLayer = "cli_env";
  } else if (cliSlugRaw !== undefined) {
    tokenProfile = resolveTokenFileForSlug(cliSlugRaw, configDir, requireCliSlugFile);
    tokenSourceLayer = "cli_env";
  } else if (envTokenFileRaw !== undefined) {
    tokenProfile = resolveExplicitTokenFile(resolvePathFromBase(envTokenFileRaw, cwd, homeDir));
    tokenSourceLayer = "cli_env";
  } else if (envSlugRaw !== undefined) {
    tokenProfile = resolveTokenFileForSlug(envSlugRaw, configDir, requireCliSlugFile);
    tokenSourceLayer = "cli_env";
  } else if (
    globalProjectView.entry?.tokenFile !== undefined &&
    globalConfigBaseDir !== undefined
  ) {
    tokenProfile = resolveExplicitTokenFile(
      resolvePathFromBase(globalProjectView.entry.tokenFile, globalConfigBaseDir, homeDir)
    );
    tokenSourceLayer = "global_project";
  } else if (globalProjectView.entry?.slug !== undefined) {
    tokenProfile = resolveTokenFileForSlug(globalProjectView.entry.slug, configDir, false);
    tokenSourceLayer = "global_project";
  } else if (
    projectJsonView.entry?.tokenFile !== undefined &&
    projectFiles.projectRoot !== undefined
  ) {
    tokenProfile = resolveExplicitTokenFile(
      resolvePathFromBase(projectJsonView.entry.tokenFile, projectFiles.projectRoot, homeDir)
    );
    tokenSourceLayer = "project_json";
  } else if (projectJsonView.entry?.slug !== undefined) {
    tokenProfile = resolveTokenFileForSlug(projectJsonView.entry.slug, configDir, false);
    tokenSourceLayer = "project_json";
  } else if (orchestrate?.slug !== undefined) {
    tokenProfile = resolveTokenFileForSlug(orchestrate.slug, configDir, false);
    tokenSourceLayer = "orchestrate";
  } else if (
    globalDefaultsView.entry?.tokenFile !== undefined &&
    globalConfigBaseDir !== undefined
  ) {
    tokenProfile = resolveExplicitTokenFile(
      resolvePathFromBase(globalDefaultsView.entry.tokenFile, globalConfigBaseDir, homeDir)
    );
    tokenSourceLayer = "global_defaults";
  } else if (globalDefaultsView.entry?.slug !== undefined) {
    tokenProfile = resolveTokenFileForSlug(globalDefaultsView.entry.slug, configDir, false);
    tokenSourceLayer = "global_defaults";
  } else {
    tokenProfile = autoDiscoverTokenProfile(
      configDir,
      knownUrlForDiscovery,
      targetProjectIdForDiscovery
    );
    tokenSourceLayer = "auto";
  }

  const cliEnvTokenUrl = tokenSourceLayer === "cli_env" ? tokenProfile?.data.baseUrl : undefined;
  const globalProjectTokenUrl =
    tokenSourceLayer === "global_project" ? tokenProfile?.data.baseUrl : undefined;
  const projectTokenUrl =
    tokenSourceLayer === "project_json" || tokenSourceLayer === "orchestrate"
      ? tokenProfile?.data.baseUrl
      : undefined;
  const fallbackTokenUrl =
    tokenSourceLayer === "global_defaults" || tokenSourceLayer === "auto"
      ? tokenProfile?.data.baseUrl
      : undefined;

  const resolvedUrl = pickFirst(
    cliOrEnvUrl,
    cliEnvTokenUrl,
    globalProjectView.entry?.url,
    globalProjectTokenUrl,
    projectJsonView.entry?.url,
    orchestrate?.url,
    projectTokenUrl,
    globalDefaultsView.entry?.url,
    fallbackTokenUrl
  );

  const tokenMatchesOrigin =
    tokenProfile !== undefined &&
    (resolvedUrl === undefined ||
      tokenProfile.data.baseUrl === undefined ||
      tokenProfile.data.baseUrl === resolvedUrl);

  const tokenProfileProjectId = tokenMatchesOrigin ? tokenProfile?.data.projectId : undefined;
  const tokenProfileRepoId = tokenMatchesOrigin ? tokenProfile?.data.repoId : undefined;

  const cliEnvTokenProjectId = tokenSourceLayer === "cli_env" ? tokenProfileProjectId : undefined;
  const globalProjectTokenProjectId =
    tokenSourceLayer === "global_project" ? tokenProfileProjectId : undefined;
  const projectTokenProjectId =
    tokenSourceLayer === "project_json" || tokenSourceLayer === "orchestrate"
      ? tokenProfileProjectId
      : undefined;
  const fallbackTokenProjectId =
    tokenSourceLayer === "global_defaults" || tokenSourceLayer === "auto"
      ? tokenProfileProjectId
      : undefined;

  const resolvedProject = pickFirst(
    cliProject,
    envProject,
    cliEnvTokenProjectId,
    globalProjectView.entry?.project,
    globalProjectView.entry?.projectId,
    globalProjectView.entry?.projectKey,
    globalProjectTokenProjectId,
    projectJsonView.entry?.project,
    projectJsonView.entry?.projectId,
    projectJsonView.entry?.projectKey,
    orchestrate?.projectId,
    orchestrate?.projectKey,
    projectTokenProjectId,
    globalDefaultsView.entry?.project,
    globalDefaultsView.entry?.projectId,
    globalDefaultsView.entry?.projectKey,
    fallbackTokenProjectId
  );

  const resolvedPreferredActor = pickFirst(
    nonEmpty(cli.actor),
    nonEmpty(env.PROJECTZ_ACTOR),
    resolveLayerActor(globalProjectView, effectiveShortRole),
    resolveLayerActor(projectJsonView, effectiveShortRole),
    resolveLayerActor(globalDefaultsView, effectiveShortRole)
  );

  const explicitCliOrEnvTokenSource =
    cliTokenFileRaw !== undefined ||
    cliSlugRaw !== undefined ||
    envTokenFileRaw !== undefined ||
    envSlugRaw !== undefined;

  let selectedRoleToken: SelectedRoleToken | undefined;
  if (
    !hasExplicitToken &&
    tokenMatchesOrigin &&
    tokenProfile !== undefined &&
    (preliminaryDevActorId === undefined || explicitCliOrEnvTokenSource)
  ) {
    selectedRoleToken = selectRoleTokenFromProfile(
      tokenProfile,
      effectiveShortRole,
      resolvedPreferredActor
    );
  }

  const globalProjectToken =
    preliminaryDevActorId === undefined &&
    (globalProjectView.entry?.url === undefined ||
      resolvedUrl === undefined ||
      globalProjectView.entry.url === resolvedUrl)
      ? resolveLayerToken(globalProjectView)
      : undefined;

  const globalDefaultsToken =
    preliminaryDevActorId === undefined &&
    (globalDefaultsView.entry?.url === undefined ||
      resolvedUrl === undefined ||
      globalDefaultsView.entry.url === resolvedUrl)
      ? resolveLayerToken(globalDefaultsView)
      : undefined;

  const resolvedToken = pickFirst(
    cliToken,
    envToken,
    selectedRoleToken?.token,
    globalProjectToken,
    globalDefaultsToken
  );

  const resolvedActorId = selectedRoleToken?.actorId ?? resolvedPreferredActor;

  const advisoryEnvRaw = nonEmpty(env.PROJECTZ_REVIEW_ADVISORY);
  const envIsAdvisory =
    advisoryEnvRaw !== undefined
      ? parseBooleanEnv(advisoryEnvRaw, "PROJECTZ_REVIEW_ADVISORY")
      : undefined;

  const concurrencyEnvRaw = nonEmpty(env.PROJECTZ_CONCURRENCY);
  const envMaxConcurrency =
    concurrencyEnvRaw !== undefined
      ? parseStrictIntEnv(concurrencyEnvRaw, "PROJECTZ_CONCURRENCY")
      : undefined;

  const leaseTtlEnvRaw = nonEmpty(env.PROJECTZ_LEASE_TTL);
  const envLeaseTtlSeconds =
    leaseTtlEnvRaw !== undefined
      ? parseStrictIntEnv(leaseTtlEnvRaw, "PROJECTZ_LEASE_TTL")
      : undefined;

  const pollFallbackEnvRaw = nonEmpty(env.PROJECTZ_POLL_FALLBACK_MS);
  const envPollFallbackMs =
    pollFallbackEnvRaw !== undefined
      ? parseStrictIntEnv(pollFallbackEnvRaw, "PROJECTZ_POLL_FALLBACK_MS")
      : undefined;

  interface RuntimeOptionLayer {
    runtime?: string;
    effectiveRuntime?: string;
    model?: string;
    effort?: string;
    agentBin?: string;
    agentArgs?: readonly string[];
    customCmd?: string;
  }

  const runtimeLayerFromOptions = (
    options: ProjectzGlobalDaemonOptions | ProjectzDaemonOptions | undefined
  ): RuntimeOptionLayer => ({
    runtime: options?.runtime,
    model: nonEmpty(options?.model),
    effort: nonEmpty(options?.effort),
    agentBin: nonEmpty(options?.agentBin),
    agentArgs: options?.agentArgs,
    customCmd: nonEmpty(options?.customCmd),
  });

  const runtimeLayers: RuntimeOptionLayer[] = [
    runtimeLayerFromOptions(globalDefaultsView.entry),
    runtimeLayerFromOptions(globalDefaultsView.roleOptions),
    runtimeLayerFromOptions(projectJsonView.entry),
    runtimeLayerFromOptions(projectJsonView.roleOptions),
    runtimeLayerFromOptions(globalProjectView.entry),
    runtimeLayerFromOptions(globalProjectView.roleOptions),
    {
      runtime: nonEmpty(env.PROJECTZ_RUNTIME),
      model: nonEmpty(env.PROJECTZ_MODEL),
      effort: nonEmpty(env.PROJECTZ_EFFORT),
      agentBin: nonEmpty(env.PROJECTZ_AGENT_BIN),
      customCmd: nonEmpty(env.PROJECTZ_CUSTOM_CMD),
    },
    {
      runtime: nonEmpty(cli.runtime),
      model: nonEmpty(cli.model),
      effort: nonEmpty(cli.effort),
      agentBin: nonEmpty(cli.agentBin),
      customCmd: nonEmpty(cli.customCmd),
    },
  ];

  let inheritedRuntime: string | undefined;
  let runtimeLayerIndex = -1;
  for (let i = 0; i < runtimeLayers.length; i += 1) {
    const layer = runtimeLayers[i];
    if (!layer) {
      continue;
    }
    layer.effectiveRuntime = layer.runtime ?? inheritedRuntime;
    inheritedRuntime = layer.effectiveRuntime;
    if (layer.runtime !== undefined) {
      runtimeLayerIndex = i;
    }
  }
  const finalRuntime =
    runtimeLayerIndex >= 0 ? runtimeLayers[runtimeLayerIndex]?.runtime : undefined;
  const normalizedFinalRuntime = finalRuntime ?? "agy";
  const compatibleRuntimeLayers = runtimeLayers.filter(
    (layer, i) =>
      i >= runtimeLayerIndex || (layer.effectiveRuntime ?? "agy") === normalizedFinalRuntime
  );

  function pickRuntimeOption<K extends "model" | "effort" | "agentBin" | "customCmd" | "agentArgs">(
    key: K
  ): RuntimeOptionLayer[K] {
    for (let i = compatibleRuntimeLayers.length - 1; i >= 0; i -= 1) {
      const value = compatibleRuntimeLayers[i]?.[key];
      if (value !== undefined) {
        return value;
      }
    }
    return undefined;
  }

  const resolveRoleRuntime = (targetRole: "builder" | "reviewer" | "pm"): string | undefined => {
    const gpView = makeScopedView(matchedGlobal?.entry, targetRole, globalConfigBaseDir);
    const pjView = makeScopedView(projectConfig, targetRole, projectFiles.projectRoot);
    const gdView = makeScopedView(globalConfig, targetRole, globalConfigBaseDir);
    return pickFirst(
      targetRole === effectiveShortRole ? nonEmpty(cli.runtime) : undefined,
      targetRole === effectiveShortRole ? nonEmpty(env.PROJECTZ_RUNTIME) : undefined,
      gpView.roleOptions?.runtime,
      gpView.entry?.runtime,
      pjView.roleOptions?.runtime,
      pjView.entry?.runtime,
      gdView.roleOptions?.runtime,
      gdView.entry?.runtime
    );
  };

  const configAgentArgs = pickRuntimeOption("agentArgs") ?? [];
  const resolvedAgentArgs = [...configAgentArgs, ...(cli.agentArgs ?? [])];

  const orchestrateRoleKey = effectiveShortRole === "pm" ? "triage" : effectiveShortRole;
  const resolvedOrchestrateMcpServer =
    orchestrate?.mcpServers?.[orchestrateRoleKey] ??
    (orchestrate?.serverPrefix !== undefined
      ? `${orchestrate.serverPrefix}-${orchestrateRoleKey}`
      : undefined);

  const resolvedMcpServer = pickFirst(
    nonEmpty(cli.mcpServer),
    nonEmpty(env.PROJECTZ_MCP_SERVER),
    resolveLayerMcpServer(globalProjectView, effectiveShortRole),
    resolveLayerMcpServer(projectJsonView, effectiveShortRole),
    resolvedOrchestrateMcpServer,
    resolveLayerMcpServer(globalDefaultsView, effectiveShortRole)
  );

  const resolvedSlug = pickFirst(
    cliSlugRaw,
    envSlugRaw,
    globalProjectView.entry?.slug,
    projectJsonView.entry?.slug,
    orchestrate?.slug,
    globalDefaultsView.entry?.slug,
    tokenProfile?.slug
  );

  const resolvedServerPrefix = pickFirst(
    globalProjectView.entry?.serverPrefix,
    projectJsonView.entry?.serverPrefix,
    orchestrate?.serverPrefix,
    globalDefaultsView.entry?.serverPrefix
  );

  return {
    cwd,
    homeDir,
    configDir,
    globalConfigPath: resolvedGlobalConfigPath,
    configFilePath: explicitConfigFilePath,
    repoDir,
    projectFiles,
    projectConfig,
    orchestrate,
    globalConfig,
    matchedGlobalProjectKey: matchedGlobal?.key,
    tokenProfile,
    tokenMatchesOrigin,
    slug: resolvedSlug,
    harness: pickFirst(
      globalProjectView.entry?.harness,
      projectJsonView.entry?.harness,
      globalDefaultsView.entry?.harness
    ),
    serverPrefix: resolvedServerPrefix,
    roles: pickFirst(
      globalProjectView.entry?.roles,
      projectJsonView.entry?.roles,
      globalDefaultsView.entry?.roles
    ),
    repoId: pickFirst(
      tokenSourceLayer === "cli_env" ? tokenProfileRepoId : undefined,
      globalProjectView.entry?.repoId,
      tokenSourceLayer === "global_project" ? tokenProfileRepoId : undefined,
      projectJsonView.entry?.repoId,
      tokenSourceLayer === "project_json" || tokenSourceLayer === "orchestrate"
        ? tokenProfileRepoId
        : undefined,
      globalDefaultsView.entry?.repoId,
      tokenSourceLayer === "global_defaults" || tokenSourceLayer === "auto"
        ? tokenProfileRepoId
        : undefined
    ),
    projectId: pickFirst(
      cliEnvTokenProjectId,
      globalProjectView.entry?.projectId,
      globalProjectTokenProjectId,
      projectJsonView.entry?.projectId,
      orchestrate?.projectId,
      projectTokenProjectId,
      globalDefaultsView.entry?.projectId,
      fallbackTokenProjectId
    ),
    projectKey: pickFirst(
      globalProjectView.entry?.projectKey,
      projectJsonView.entry?.projectKey,
      orchestrate?.projectKey,
      globalDefaultsView.entry?.projectKey
    ),
    actorId: resolvedActorId,
    mcpServers: orchestrate?.mcpServers,
    url: resolvedUrl,
    project: resolvedProject,
    token: resolvedToken,
    devActorId: preliminaryDevActorId,
    clientId: pickFirst(
      nonEmpty(cli.clientId),
      nonEmpty(env.PROJECTZ_CLIENT_ID),
      nonEmpty(globalProjectView.roleOptions?.clientId),
      nonEmpty(globalProjectView.entry?.clientId),
      nonEmpty(projectJsonView.roleOptions?.clientId),
      nonEmpty(projectJsonView.entry?.clientId),
      nonEmpty(globalDefaultsView.roleOptions?.clientId),
      nonEmpty(globalDefaultsView.entry?.clientId)
    ),
    name: pickFirst(
      nonEmpty(cli.name),
      nonEmpty(env.PROJECTZ_WORKER_NAME),
      nonEmpty(env.PROJECTZ_NAME),
      nonEmpty(globalProjectView.roleOptions?.name),
      nonEmpty(globalProjectView.entry?.name),
      nonEmpty(projectJsonView.roleOptions?.name),
      nonEmpty(projectJsonView.entry?.name),
      nonEmpty(globalDefaultsView.roleOptions?.name),
      nonEmpty(globalDefaultsView.entry?.name)
    ),
    hostname: pickFirst(
      nonEmpty(cli.hostname),
      nonEmpty(env.PROJECTZ_HOSTNAME),
      nonEmpty(globalProjectView.roleOptions?.hostname),
      nonEmpty(globalProjectView.entry?.hostname),
      nonEmpty(projectJsonView.roleOptions?.hostname),
      nonEmpty(projectJsonView.entry?.hostname),
      nonEmpty(globalDefaultsView.roleOptions?.hostname),
      nonEmpty(globalDefaultsView.entry?.hostname)
    ),
    lane: pickFirst(
      nonEmpty(cli.lane),
      nonEmpty(env.PROJECTZ_LANE),
      nonEmpty(globalProjectView.roleOptions?.lane),
      nonEmpty(globalProjectView.entry?.lane),
      nonEmpty(projectJsonView.roleOptions?.lane),
      nonEmpty(projectJsonView.entry?.lane),
      nonEmpty(globalDefaultsView.roleOptions?.lane),
      nonEmpty(globalDefaultsView.entry?.lane)
    ),
    role: resolvedRoleRaw,
    reviewFocus: pickFirst(
      nonEmpty(cli.reviewFocus),
      nonEmpty(env.PROJECTZ_REVIEW_FOCUS),
      nonEmpty(globalProjectView.roleOptions?.reviewFocus),
      nonEmpty(globalProjectView.entry?.reviewFocus),
      nonEmpty(projectJsonView.roleOptions?.reviewFocus),
      nonEmpty(projectJsonView.entry?.reviewFocus),
      nonEmpty(globalDefaultsView.roleOptions?.reviewFocus),
      nonEmpty(globalDefaultsView.entry?.reviewFocus)
    ),
    isAdvisory: pickFirst(
      cli.isAdvisory,
      envIsAdvisory,
      globalProjectView.roleOptions?.isAdvisory,
      globalProjectView.entry?.isAdvisory,
      projectJsonView.roleOptions?.isAdvisory,
      projectJsonView.entry?.isAdvisory,
      globalDefaultsView.roleOptions?.isAdvisory,
      globalDefaultsView.entry?.isAdvisory
    ),
    baseBranch: pickFirst(
      nonEmpty(cli.baseBranch),
      nonEmpty(env.PROJECTZ_BASE_BRANCH),
      nonEmpty(globalProjectView.roleOptions?.baseBranch),
      nonEmpty(globalProjectView.entry?.baseBranch),
      nonEmpty(projectJsonView.roleOptions?.baseBranch),
      nonEmpty(projectJsonView.entry?.baseBranch),
      nonEmpty(orchestrate?.baseBranch),
      nonEmpty(globalDefaultsView.roleOptions?.baseBranch),
      nonEmpty(globalDefaultsView.entry?.baseBranch)
    ),
    runtime: finalRuntime,
    builderRuntime: resolveRoleRuntime("builder"),
    reviewerRuntime: resolveRoleRuntime("reviewer"),
    pmRuntime: resolveRoleRuntime("pm"),
    agentBin: pickRuntimeOption("agentBin"),
    agentArgs: resolvedAgentArgs,
    customCmd: pickRuntimeOption("customCmd"),
    model: pickRuntimeOption("model"),
    effort: pickRuntimeOption("effort"),
    skill: pickFirst(
      nonEmpty(cli.skill),
      nonEmpty(env.PROJECTZ_SKILL),
      nonEmpty(globalProjectView.roleOptions?.skill),
      nonEmpty(globalProjectView.entry?.skill),
      nonEmpty(projectJsonView.roleOptions?.skill),
      nonEmpty(projectJsonView.entry?.skill),
      nonEmpty(globalDefaultsView.roleOptions?.skill),
      nonEmpty(globalDefaultsView.entry?.skill)
    ),
    skillPath: pickFirst(
      resolveOptionPath(cli.skillPath, cwd, homeDir),
      resolveOptionPath(env.PROJECTZ_SKILL_PATH, cwd, homeDir),
      resolveOptionPath(globalProjectView.roleOptions?.skillPath, globalConfigBaseDir, homeDir),
      resolveOptionPath(globalProjectView.entry?.skillPath, globalConfigBaseDir, homeDir),
      resolveOptionPath(projectJsonView.roleOptions?.skillPath, projectFiles.projectRoot, homeDir),
      resolveOptionPath(projectJsonView.entry?.skillPath, projectFiles.projectRoot, homeDir),
      resolveOptionPath(globalDefaultsView.roleOptions?.skillPath, globalConfigBaseDir, homeDir),
      resolveOptionPath(globalDefaultsView.entry?.skillPath, globalConfigBaseDir, homeDir)
    ),
    mcpServer: resolvedMcpServer,
    worktreeDir: pickFirst(
      resolveOptionPath(cli.worktreeDir, cwd, homeDir),
      resolveOptionPath(env.PROJECTZ_WORKTREE_DIR, cwd, homeDir),
      resolveOptionPath(globalProjectView.roleOptions?.worktreeDir, globalConfigBaseDir, homeDir),
      resolveOptionPath(globalProjectView.entry?.worktreeDir, globalConfigBaseDir, homeDir),
      resolveOptionPath(
        projectJsonView.roleOptions?.worktreeDir,
        projectFiles.projectRoot,
        homeDir
      ),
      resolveOptionPath(projectJsonView.entry?.worktreeDir, projectFiles.projectRoot, homeDir),
      resolveOptionPath(globalDefaultsView.roleOptions?.worktreeDir, globalConfigBaseDir, homeDir),
      resolveOptionPath(globalDefaultsView.entry?.worktreeDir, globalConfigBaseDir, homeDir)
    ),
    maxConcurrency: pickFirst(
      cli.maxConcurrency,
      envMaxConcurrency,
      globalProjectView.roleOptions?.maxConcurrency,
      globalProjectView.entry?.maxConcurrency,
      projectJsonView.roleOptions?.maxConcurrency,
      projectJsonView.entry?.maxConcurrency,
      globalDefaultsView.roleOptions?.maxConcurrency,
      globalDefaultsView.entry?.maxConcurrency
    ),
    claimMode: pickFirst(
      nonEmpty(cli.claimMode),
      nonEmpty(env.PROJECTZ_CLAIM_MODE),
      globalProjectView.roleOptions?.claimMode,
      globalProjectView.entry?.claimMode,
      projectJsonView.roleOptions?.claimMode,
      projectJsonView.entry?.claimMode,
      globalDefaultsView.roleOptions?.claimMode,
      globalDefaultsView.entry?.claimMode
    ),
    leaseTtlSeconds: pickFirst(
      cli.leaseTtlSeconds,
      envLeaseTtlSeconds,
      globalProjectView.roleOptions?.leaseTtlSeconds,
      globalProjectView.entry?.leaseTtlSeconds,
      projectJsonView.roleOptions?.leaseTtlSeconds,
      projectJsonView.entry?.leaseTtlSeconds,
      globalDefaultsView.roleOptions?.leaseTtlSeconds,
      globalDefaultsView.entry?.leaseTtlSeconds
    ),
    pollFallbackMs: pickFirst(
      cli.pollFallbackMs,
      envPollFallbackMs,
      globalProjectView.roleOptions?.pollFallbackMs,
      globalProjectView.entry?.pollFallbackMs,
      projectJsonView.roleOptions?.pollFallbackMs,
      projectJsonView.entry?.pollFallbackMs,
      globalDefaultsView.roleOptions?.pollFallbackMs,
      globalDefaultsView.entry?.pollFallbackMs
    ),
    once: cli.once ?? false,
    dryRun: cli.dryRun ?? false,
  };
}
