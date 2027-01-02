import { z } from "zod";
import { sha256Hex, generateApiToken } from "../auth/crypto";
import { computeDagMetrics, type DagEdge, type DagMetrics } from "../domain/dag";
import { formatBoardEventLine } from "../domain/event-lines";
import { TRAJECTORY_EVENT_TYPES } from "../domain/trajectory";
import { fenceUntrustedGitHubText, truncateToTokenBudget } from "../domain/fencing";
import {
  type WorkItemMergeEligibility,
  type WorkItemMergeEligibilityPr,
  evaluateMergeEligibility,
} from "../domain/merge";
import {
  ActiveVcsProviderIdSchema,
  ActorRoleSchema,
  type ActorRoleTelemetry,
  ActorRowSchema,
  ActorScopeSchema,
  AgentUsageEventRowSchema,
  ApprovalGateRowSchema,
  CheckpointRowSchema,
  type CostSourceBreakdown,
  CostSourceSchema,
  DEFAULT_REVIEW_FOCUS,
  DEFAULT_REVIEW_MAX_ERROR_RETRIES,
  DEFAULT_WORK_ITEM_BUDGET,
  ExternalWaitInfoSchema,
  MAX_VERDICT_SUMMARY_LENGTH,
  ProjectRepositoryRowSchema,
  ProjectRowSchema,
  type ProjectTelemetry,
  PullRequestLinkRowSchema,
  RepoIdentifierPartSchema,
  ReviewFindingRowSchema,
  ReviewGateVerdictSchema,
  ReviewLeaseRowSchema,
  ReviewVerdictRowSchema,
  StringArraySchema,
  type UsageSummary,
  type VcsMergeMethod,
  VcsMergeMethodSchema,
  VcsProviderIdSchema,
  WorkItemBudgetSchema,
  type WorkItemAction,
  WorkItemMediaRowSchema,
  WorkItemRowSchema,
  WorkItemSummaryRowSchema,
  WorkerReviewTicketSchema,
  hasScope,
} from "../domain/schemas";
import {
  createSnapshotFromWorkItem,
  getWorkItemCapabilities,
  isSpecComplete,
  toActiveReviewLeaseContext,
} from "../domain/state-machine";
import type {
  ActiveReviewLease,
  ActorRecord,
  ActorRole,
  ActorScope,
  AgentCheckpoint,
  AgentUsageEventRecord,
  ApprovalGateRecord,
  AuthenticatedActor,
  CostSource,
  ModelUsageTelemetry,
  ProjectEventRecord,
  ProjectRecord,
  ProjectRepositoryRecord,
  PullRequestLinkRecord,
  ReviewFinding,
  ReviewVerdictRecord,
  ReviewVerdictSummary,
  RoleMessageRecord,
  UpdateActorInput,
  WorkItemBudget,
  WorkItemMediaRecord,
  WorkItemModelUsageTag,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemType,
} from "../domain/types";
import type { WorkerReviewTicket } from "../domain/worker-protocol";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";
import { parseJsonWithSchema } from "../lib/json";
import { buildWorkItemPermalink } from "../lib/urls";
import { isActiveVcsProviderId } from "../vcs/registry";
import type { ActiveVcsProviderId } from "../vcs/types";
import { buildPublicMediaUrl, putPublicMediaArtifact } from "./artifacts";
import { mapProjectEventRow, mapRoleMessageRow } from "./event-mappers";

const MAX_CONTEXT_CHARS = 10_000;
const EXTERNAL_VCS_ACTOR_PREFIXES = ["github", "gitlab", "gitea", "forgejo", "vcs"] as const;

function isExternalVcsActorId(actorId: string): boolean {
  return EXTERNAL_VCS_ACTOR_PREFIXES.some(
    (prefix) => actorId === prefix || actorId.startsWith(`${prefix}:`)
  );
}

export const ALL_STATUSES: readonly WorkItemStatus[] = [
  "backlog",
  "specifying",
  "awaiting_spec_approval",
  "ready",
  "leased",
  "in_progress",
  "awaiting_external",
  "in_review",
  "changes_requested",
  "awaiting_human_approval",
  "blocked",
  "done",
  "quarantined",
  "canceled",
];

export function createEmptyStatusCounts(): Record<WorkItemStatus, number> {
  return {
    backlog: 0,
    specifying: 0,
    awaiting_spec_approval: 0,
    ready: 0,
    leased: 0,
    in_progress: 0,
    awaiting_external: 0,
    in_review: 0,
    changes_requested: 0,
    awaiting_human_approval: 0,
    blocked: 0,
    done: 0,
    quarantined: 0,
    canceled: 0,
  };
}

export function mapProjectRow(rawRow: unknown): ProjectRecord {
  const row = ProjectRowSchema.parse(rawRow);
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    defaultBudget: parseJsonWithSchema(
      row.default_budget_json,
      WorkItemBudgetSchema,
      "projects.default_budget_json"
    ),
    trustBoundaryGlobs: parseJsonWithSchema(
      row.trust_boundary_globs_json,
      StringArraySchema,
      "projects.trust_boundary_globs_json"
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapRepositoryRow(rawRow: unknown): ProjectRepositoryRecord {
  const row = ProjectRepositoryRowSchema.parse(rawRow);
  const provider: ActiveVcsProviderId =
    row.provider === undefined || row.provider === null
      ? "github"
      : ActiveVcsProviderIdSchema.parse(row.provider);
  return {
    id: row.id,
    projectId: row.project_id,
    provider,
    owner: row.github_owner,
    repo: row.github_repo,
    defaultBranch: row.default_branch,
    installationId: row.installation_id,
    autoMergeEnabled: row.auto_merge_enabled === 1,
  };
}

export const WORK_ITEM_SUMMARY_COLUMNS = Object.keys(
  WorkItemSummaryRowSchema.shape
).join(", ");

function mapWorkItemRowFields(
  row: z.infer<typeof WorkItemSummaryRowSchema>,
  specMarkdown: string
): WorkItemRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    itemKey: row.item_key,
    parentId: row.parent_id,
    type: row.type,
    title: row.title,
    specMarkdown,
    acceptanceCriteria: parseJsonWithSchema(
      row.acceptance_criteria_json,
      StringArraySchema,
      "work_items.acceptance_criteria_json"
    ),
    specFeedback: row.spec_feedback ?? null,
    status: row.status,
    priority: row.priority,
    targetRepoId: row.target_repo_id,
    labels: parseJsonWithSchema(row.labels_json, StringArraySchema, "work_items.labels_json"),
    lane: row.lane ?? null,
    isBrief: (row.is_brief ?? 0) === 1,
    externalWait: row.external_wait_json
      ? parseJsonWithSchema(
          row.external_wait_json,
          ExternalWaitInfoSchema,
          "work_items.external_wait_json"
        )
      : null,
    budget: parseJsonWithSchema(
      row.budget_json,
      WorkItemBudgetSchema,
      "work_items.budget_json"
    ),
    attemptsUsed: row.attempts_used,
    fixRoundsUsed: row.fix_rounds_used,
    turnsUsed: row.turns_used,
    costUsdUsed: row.cost_usd_used,
    activeLeaseActorId: row.active_lease_actor_id,
    activeFencingToken: row.active_fencing_token,
    leaseExpiresAt: row.lease_expires_at,
    reviewLeases: [],
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapWorkItemRow(rawRow: unknown): WorkItemRecord {
  const row = WorkItemRowSchema.parse(rawRow);
  return mapWorkItemRowFields(row, row.spec_markdown);
}

export function mapWorkItemSummaryRow(rawRow: unknown): WorkItemRecord {
  const row = WorkItemSummaryRowSchema.parse(rawRow);
  return mapWorkItemRowFields(row, "");
}

function extractTokenPrefix(rawToken: string): string {
  return rawToken.slice(0, 8);
}

function dedupeScopes(scopes: readonly ActorScope[]): ActorScope[] {
  const seen = new Set<ActorScope>();
  const deduped: ActorScope[] = [];
  for (const scope of scopes) {
    if (!seen.has(scope)) {
      seen.add(scope);
      deduped.push(scope);
    }
  }
  return deduped;
}

export function mapActorRow(rawRow: unknown): ActorRecord {
  const row = ActorRowSchema.parse(rawRow);
  return {
    id: row.id,
    displayName: row.display_name,
    role: row.role,
    scopes: parseJsonWithSchema(
      row.scopes_json,
      z.array(ActorScopeSchema),
      "actors.scopes_json"
    ),
    isActive: row.is_active === 1,
    hasToken: row.token_hash !== null && row.token_hash.length > 0,
    tokenPrefix: row.token_prefix ?? null,
    tokenRotatedAt: row.token_rotated_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? null,
  };
}

export function mapPullRequestRow(rawRow: unknown): PullRequestLinkRecord {
  const row = PullRequestLinkRowSchema.parse(rawRow);
  return {
    id: row.id,
    workItemId: row.work_item_id,
    repoId: row.repo_id,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
    branchName: row.branch_name,
    headSha: row.head_sha,
    prState: row.pr_state,
    ciStatus: row.ci_status,
    verificationR2Key: row.verification_r2_key,
    lastSyncedAt: row.last_synced_at,
  };
}

export function mapApprovalGateRow(rawRow: unknown): ApprovalGateRecord {
  const row = ApprovalGateRowSchema.parse(rawRow);
  return {
    id: row.id,
    workItemId: row.work_item_id,
    gateType: row.gate_type,
    reason: row.reason,
    requestedBy: row.requested_by,
    status: row.status,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

function mapCheckpointRow(rawRow: unknown): AgentCheckpoint {
  const row = CheckpointRowSchema.parse(rawRow);
  return {
    id: row.id,
    workItemId: row.work_item_id,
    fencingToken: row.fencing_token,
    actorId: row.actor_id,
    summary: row.summary,
    decisions: parseJsonWithSchema(
      row.decisions_json,
      StringArraySchema,
      "agent_checkpoints.decisions_json"
    ),
    filesTouched: parseJsonWithSchema(
      row.files_touched_json,
      StringArraySchema,
      "agent_checkpoints.files_touched_json"
    ),
    gitBranch: row.git_branch,
    gitHeadSha: row.git_head_sha,
    nextStep: row.next_step,
    turnsUsedDelta: row.turns_used_delta,
    costUsdDelta: row.cost_usd_delta,
    artifactR2Key: row.artifact_r2_key,
    createdAt: row.created_at,
  };
}

function mapReviewFindingRow(rawRow: unknown): ReviewFinding {
  const row = ReviewFindingRowSchema.parse(rawRow);
  return {
    id: row.id,
    workItemId: row.work_item_id,
    actorId: row.actor_id,
    verdict: row.verdict,
    verdictId: row.verdict_id ?? null,
    ruleName: row.rule_name ?? null,
    filePath: row.file_path,
    lineNumber: row.line_number,
    severity: row.severity,
    body: row.body,
    isResolved: row.is_resolved === 1,
    createdAt: row.created_at,
  };
}

function mapReviewVerdictRow(rawRow: unknown): ReviewVerdictRecord {
  const row = ReviewVerdictRowSchema.parse(rawRow);
  return {
    id: row.id,
    workItemId: row.work_item_id,
    actorId: row.actor_id,
    focus: row.focus,
    isAdvisory: row.is_advisory === 1,
    verdict: row.verdict,
    reviewedSha: row.reviewed_sha,
    baseSha: row.base_sha,
    frozenDefaultSha: row.frozen_default_sha,
    provider: row.provider,
    model: row.model,
    summary: row.summary,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  };
}

function mapWorkItemMediaRow(
  rawRow: unknown,
  mediaUrlEnv?: { R2_PUBLIC_HOST?: string; APP_BASE_URL?: string }
): WorkItemMediaRecord {
  const row = WorkItemMediaRowSchema.parse(rawRow);
  return {
    id: row.id,
    workItemId: row.work_item_id,
    actorId: row.actor_id,
    label: row.label,
    pairGroup: row.pair_group,
    pairRole: row.pair_role,
    r2Key: row.r2_key,
    url: buildPublicMediaUrl(mediaUrlEnv ?? {}, row.r2_key),
    contentType: row.content_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
    createdAt: row.created_at,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

export async function createProject(
  db: D1Database,
  input: {
    key: string;
    name: string;
    description?: string;
    defaultBudget?: Partial<WorkItemBudget>;
    trustBoundaryGlobs?: string[];
  }
): Promise<ProjectRecord> {
  const now = new Date().toISOString();
  const id = generateUlid();
  const defaultBudget: WorkItemBudget = {
    ...DEFAULT_WORK_ITEM_BUDGET,
    ...input.defaultBudget,
  };
  const trustBoundaryGlobs = input.trustBoundaryGlobs ?? [];
  const description = input.description ?? "";

  try {
    await db
      .prepare(
        `INSERT INTO projects (
          id, key, name, description, default_budget_json, trust_boundary_globs_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        input.key,
        input.name,
        description,
        JSON.stringify(defaultBudget),
        JSON.stringify(trustBoundaryGlobs),
        now,
        now
      )
      .run();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new DomainError("CONFLICT", `Project key '${input.key}' already exists`);
    }
    throw error;
  }

  return {
    id,
    key: input.key,
    name: input.name,
    description,
    defaultBudget,
    trustBoundaryGlobs,
    createdAt: now,
    updatedAt: now,
  };
}

export async function listProjects(db: D1Database): Promise<ProjectRecord[]> {
  const result = await db
    .prepare("SELECT * FROM projects ORDER BY created_at DESC")
    .all();
  return result.results.map((row) => mapProjectRow(row));
}

export async function getProjectById(
  db: D1Database,
  projectId: string
): Promise<ProjectRecord> {
  const row = await db
    .prepare("SELECT * FROM projects WHERE id = ? LIMIT 1")
    .bind(projectId)
    .first();
  if (!row) {
    throw new DomainError("NOT_FOUND", `Project '${projectId}' not found`);
  }
  return mapProjectRow(row);
}

const IntegrationProviderRowSchema = z.object({
  provider: VcsProviderIdSchema,
});

async function resolveDefaultRepositoryProvider(
  db: D1Database,
  projectId: string
): Promise<ActiveVcsProviderId> {
  const row = await db
    .prepare("SELECT provider FROM project_vcs_integrations WHERE project_id = ? LIMIT 1")
    .bind(projectId)
    .first();
  if (!row) {
    return "github";
  }
  const parsed = IntegrationProviderRowSchema.parse(row);
  return isActiveVcsProviderId(parsed.provider) ? parsed.provider : "github";
}

export async function addProjectRepository(
  db: D1Database,
  projectId: string,
  input: {
    provider?: ActiveVcsProviderId;
    owner: string;
    repo: string;
    defaultBranch?: string;
    installationId?: number;
    autoMergeEnabled?: boolean;
  }
): Promise<ProjectRepositoryRecord> {
  await getProjectById(db, projectId);
  const id = generateUlid();
  const provider = input.provider ?? (await resolveDefaultRepositoryProvider(db, projectId));
  if (provider !== "gitlab") {
    const parsed = RepoIdentifierPartSchema.safeParse(input.owner);
    if (!parsed.success) {
      throw new DomainError(
        "BAD_REQUEST",
        parsed.error.issues[0]?.message ?? "Repository owner is invalid"
      );
    }
  }
  const defaultBranch = input.defaultBranch ?? "main";
  const installationId = input.installationId ?? 0;
  const autoMergeEnabled = input.autoMergeEnabled ?? false;

  try {
    await db
      .prepare(
        `INSERT INTO project_repositories (
          id, project_id, provider, github_owner, github_repo, default_branch, installation_id, auto_merge_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        projectId,
        provider,
        input.owner,
        input.repo,
        defaultBranch,
        installationId,
        autoMergeEnabled ? 1 : 0
      )
      .run();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new DomainError(
        "CONFLICT",
        `Repository '${input.owner}/${input.repo}' is already registered`
      );
    }
    throw error;
  }

  return {
    id,
    projectId,
    provider,
    owner: input.owner,
    repo: input.repo,
    defaultBranch,
    installationId,
    autoMergeEnabled,
  };
}

export async function updateProjectRepository(
  db: D1Database,
  projectId: string,
  repoId: string,
  input: {
    defaultBranch?: string;
    installationId?: number;
    autoMergeEnabled?: boolean;
  }
): Promise<ProjectRepositoryRecord> {
  await getProjectById(db, projectId);
  const row = await db
    .prepare("SELECT * FROM project_repositories WHERE id = ? AND project_id = ? LIMIT 1")
    .bind(repoId, projectId)
    .first();
  if (!row) {
    throw new DomainError(
      "NOT_FOUND",
      `Repository '${repoId}' not found in project '${projectId}'`
    );
  }

  const existing = mapRepositoryRow(row);
  const defaultBranch =
    input.defaultBranch !== undefined ? input.defaultBranch.trim() : existing.defaultBranch;
  if (!defaultBranch) {
    throw new DomainError("BAD_REQUEST", "defaultBranch must not be empty");
  }
  const installationId =
    input.installationId !== undefined ? input.installationId : existing.installationId;
  const autoMergeEnabled =
    input.autoMergeEnabled !== undefined ? input.autoMergeEnabled : existing.autoMergeEnabled;

  await db
    .prepare(
      `UPDATE project_repositories
       SET default_branch = ?, installation_id = ?, auto_merge_enabled = ?
       WHERE id = ? AND project_id = ?`
    )
    .bind(defaultBranch, installationId, autoMergeEnabled ? 1 : 0, repoId, projectId)
    .run();

  return {
    ...existing,
    defaultBranch,
    installationId,
    autoMergeEnabled,
  };
}

export async function deleteProjectRepository(
  db: D1Database,
  projectId: string,
  repoId: string
): Promise<{ deleted: true; repoId: string }> {
  await getProjectById(db, projectId);
  const row = await db
    .prepare("SELECT id FROM project_repositories WHERE id = ? AND project_id = ? LIMIT 1")
    .bind(repoId, projectId)
    .first();
  if (!row) {
    throw new DomainError(
      "NOT_FOUND",
      `Repository '${repoId}' not found in project '${projectId}'`
    );
  }

  await db.batch([
    db
      .prepare("UPDATE work_items SET target_repo_id = NULL WHERE target_repo_id = ?")
      .bind(repoId),
    db
      .prepare("DELETE FROM project_repositories WHERE id = ? AND project_id = ?")
      .bind(repoId, projectId),
  ]);

  return { deleted: true, repoId };
}

export async function listProjectRepositories(
  db: D1Database,
  projectId: string
): Promise<ProjectRepositoryRecord[]> {
  await getProjectById(db, projectId);
  const result = await db
    .prepare("SELECT * FROM project_repositories WHERE project_id = ? ORDER BY github_owner ASC, github_repo ASC")
    .bind(projectId)
    .all();
  return result.results.map((row) => mapRepositoryRow(row));
}

const ACTOR_SELECT_COLUMNS =
  "id, display_name, role, token_hash, token_prefix, token_rotated_at, scopes_json, is_active, created_at, updated_at";

export async function createActor(
  db: D1Database,
  input: {
    id?: string;
    displayName: string;
    role: ActorRole;
    scopes: ActorScope[];
  }
): Promise<{ actor: ActorRecord; token: string }> {
  const id = input.id ?? generateUlid();
  const scopes = dedupeScopes(input.scopes);
  const rawToken = generateApiToken();
  const tokenHash = await sha256Hex(rawToken);
  const tokenPrefix = extractTokenPrefix(rawToken);
  const now = new Date().toISOString();

  try {
    await db
      .prepare(
        `INSERT INTO actors (
          id, display_name, role, token_hash, token_prefix, token_rotated_at, scopes_json, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .bind(
        id,
        input.displayName,
        input.role,
        tokenHash,
        tokenPrefix,
        now,
        JSON.stringify(scopes),
        now,
        now
      )
      .run();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new DomainError("CONFLICT", `Actor '${id}' already exists`);
    }
    throw error;
  }

  return {
    actor: {
      id,
      displayName: input.displayName,
      role: input.role,
      scopes,
      isActive: true,
      hasToken: true,
      tokenPrefix,
      tokenRotatedAt: now,
      createdAt: now,
      updatedAt: now,
    },
    token: rawToken,
  };
}

export async function listActors(
  db: D1Database,
  filter?: { role?: ActorRole }
): Promise<ActorRecord[]> {
  const result = filter?.role
    ? await db
        .prepare(
          `SELECT ${ACTOR_SELECT_COLUMNS} FROM actors WHERE role = ? ORDER BY created_at DESC, id ASC`
        )
        .bind(filter.role)
        .all()
    : await db
        .prepare(
          `SELECT ${ACTOR_SELECT_COLUMNS} FROM actors ORDER BY created_at DESC, id ASC`
        )
        .all();
  return result.results.map((row) => mapActorRow(row));
}

export async function getActorById(
  db: D1Database,
  actorId: string
): Promise<ActorRecord> {
  const row = await db
    .prepare(`SELECT ${ACTOR_SELECT_COLUMNS} FROM actors WHERE id = ? LIMIT 1`)
    .bind(actorId)
    .first();
  if (!row) {
    throw new DomainError("NOT_FOUND", `Actor '${actorId}' not found`);
  }
  return mapActorRow(row);
}

export async function updateActor(
  db: D1Database,
  actorId: string,
  input: UpdateActorInput,
  actingActor: AuthenticatedActor
): Promise<ActorRecord> {
  const existing = await getActorById(db, actorId);

  if (actingActor.id === actorId) {
    if (input.isActive === false) {
      throw new DomainError("CONFLICT", "Cannot deactivate your own authenticated actor");
    }
    if (input.scopes !== undefined && !hasScope({ scopes: input.scopes }, "actors:write")) {
      throw new DomainError(
        "CONFLICT",
        "Cannot remove actors:write scope from your own authenticated actor"
      );
    }
  }

  const displayName = input.displayName ?? existing.displayName;
  const role = input.role ?? existing.role;
  const scopes = input.scopes !== undefined ? dedupeScopes(input.scopes) : existing.scopes;
  const isActive = input.isActive ?? existing.isActive;
  const updatedAt = new Date().toISOString();

  await db
    .prepare(
      `UPDATE actors
       SET display_name = ?, role = ?, scopes_json = ?, is_active = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(displayName, role, JSON.stringify(scopes), isActive ? 1 : 0, updatedAt, actorId)
    .run();

  return {
    ...existing,
    displayName,
    role,
    scopes,
    isActive,
    updatedAt,
  };
}

export async function rotateActorToken(
  db: D1Database,
  actorId: string
): Promise<{ actor: ActorRecord; token: string }> {
  const existing = await getActorById(db, actorId);
  const rawToken = generateApiToken();
  const tokenHash = await sha256Hex(rawToken);
  const tokenPrefix = extractTokenPrefix(rawToken);
  const now = new Date().toISOString();

  await db
    .prepare(
      `UPDATE actors
       SET token_hash = ?, token_prefix = ?, token_rotated_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(tokenHash, tokenPrefix, now, now, actorId)
    .run();

  return {
    actor: {
      ...existing,
      hasToken: true,
      tokenPrefix,
      tokenRotatedAt: now,
      updatedAt: now,
    },
    token: rawToken,
  };
}

export async function revokeActorToken(
  db: D1Database,
  actorId: string,
  actingActor: AuthenticatedActor
): Promise<ActorRecord> {
  const existing = await getActorById(db, actorId);
  if (actingActor.id === actorId && actingActor.authSource === "bearer") {
    throw new DomainError(
      "CONFLICT",
      "Cannot revoke the bearer token of your own active bearer session"
    );
  }

  const updatedAt = new Date().toISOString();
  await db
    .prepare(
      `UPDATE actors
       SET token_hash = NULL, token_prefix = NULL, token_rotated_at = NULL, updated_at = ?
       WHERE id = ?`
    )
    .bind(updatedAt, actorId)
    .run();

  return {
    ...existing,
    hasToken: false,
    tokenPrefix: null,
    tokenRotatedAt: null,
    updatedAt,
  };
}

export async function getWorkItemById(
  db: D1Database,
  workItemId: string
): Promise<WorkItemRecord> {
  const row = await db
    .prepare("SELECT * FROM work_items WHERE id = ? LIMIT 1")
    .bind(workItemId)
    .first();
  if (!row) {
    throw new DomainError("NOT_FOUND", `Work item '${workItemId}' not found`);
  }
  return mapWorkItemRow(row);
}

export async function getWorkItemByIdOrKey(
  db: D1Database,
  idOrKey: string
): Promise<WorkItemRecord> {
  const trimmed = idOrKey.trim();
  const row = await db
    .prepare("SELECT * FROM work_items WHERE id = ? OR UPPER(item_key) = UPPER(?) LIMIT 1")
    .bind(trimmed, trimmed)
    .first();
  if (!row) {
    throw new DomainError("NOT_FOUND", `Work item '${idOrKey}' not found`);
  }
  return mapWorkItemRow(row);
}

export async function getApprovalGateWithProject(
  db: D1Database,
  gateId: string
): Promise<{ gate: ApprovalGateRecord; projectId: string }> {
  const GateJoinSchema = ApprovalGateRowSchema.extend({
    project_id: z.string(),
  });
  const row = await db
    .prepare(
      `SELECT g.*, w.project_id
       FROM approval_gates g
       JOIN work_items w ON w.id = g.work_item_id
       WHERE g.id = ? LIMIT 1`
    )
    .bind(gateId)
    .first();
  if (!row) {
    throw new DomainError("NOT_FOUND", `Approval gate '${gateId}' not found`);
  }
  const parsed = GateJoinSchema.parse(row);
  return {
    gate: mapApprovalGateRow(parsed),
    projectId: parsed.project_id,
  };
}

export async function listWorkItems(
  db: D1Database,
  projectId: string,
  filters?: { status?: WorkItemStatus; type?: WorkItemType }
): Promise<WorkItemRecord[]> {
  await getProjectById(db, projectId);
  const clauses = ["project_id = ?"];
  const params: string[] = [projectId];

  if (filters?.status) {
    clauses.push("status = ?");
    params.push(filters.status);
  }
  if (filters?.type) {
    clauses.push("type = ?");
    params.push(filters.type);
  }

  const sql = `SELECT * FROM work_items WHERE ${clauses.join(" AND ")} ORDER BY priority ASC, created_at ASC`;
  const result = await db.prepare(sql).bind(...params).all();
  return result.results.map((row) => mapWorkItemRow(row));
}

export async function listReadyTasks(
  db: D1Database,
  options: {
    projectId: string;
    limit?: number;
    type?: WorkItemType;
    label?: string;
    lane?: string;
  }
): Promise<WorkItemRecord[]> {
  await getProjectById(db, options.projectId);
  const nowIso = new Date().toISOString();
  const effectiveLimit = Math.min(100, Math.max(1, options.limit ?? 20));

  const clauses = [
    "w.project_id = ?",
    "w.status IN ('ready', 'changes_requested')",
    "(w.active_lease_actor_id IS NULL OR w.lease_expires_at IS NULL OR w.lease_expires_at <= ?)",
    `NOT EXISTS (
      SELECT 1 FROM work_item_dependencies d
      JOIN work_items b ON b.id = d.blocker_id
      WHERE d.blocked_id = w.id AND b.status != 'done'
    )`,
  ];
  const params: Array<string | number> = [options.projectId, nowIso];

  if (options.type) {
    clauses.push("w.type = ?");
    params.push(options.type);
  }
  if (options.lane) {
    clauses.push("w.lane = ?");
    params.push(options.lane);
  }

  const sql = `SELECT w.* FROM work_items w WHERE ${clauses.join(" AND ")} ORDER BY w.priority ASC, w.created_at ASC`;
  const result = await db.prepare(sql).bind(...params).all();
  const items = result.results.map((row) => mapWorkItemRow(row));

  const filtered = options.label
    ? items.filter((item) => item.labels.includes(options.label ?? ""))
    : items;

  return filtered.slice(0, effectiveLimit);
}

export async function listBacklogTasks(
  db: D1Database,
  options: {
    projectId: string;
    limit?: number;
    type?: WorkItemType;
    label?: string;
    lane?: string;
    workItemIds?: string[];
  }
): Promise<WorkItemRecord[]> {
  await getProjectById(db, options.projectId);
  const effectiveLimit = Math.min(100, Math.max(1, options.limit ?? 20));

  if (options.workItemIds !== undefined && options.workItemIds.length === 0) {
    return [];
  }

  let items: WorkItemRecord[];
  if (options.workItemIds !== undefined) {
    const requestedIds = Array.from(new Set(options.workItemIds));
    const chunks = chunkIds(requestedIds);
    const chunkResults = await Promise.all(
      chunks.map(async (chunk) => {
        const placeholders = chunk.map(() => "?").join(", ");
        const clauses = [
          "w.project_id = ?",
          "w.status = 'backlog'",
          `w.id IN (${placeholders})`,
          `NOT EXISTS (
            SELECT 1 FROM work_item_dependencies d
            JOIN work_items b ON b.id = d.blocker_id
            WHERE d.blocked_id = w.id AND b.status != 'done'
          )`,
        ];
        const params: Array<string | number> = [options.projectId, ...chunk];
        if (options.type) {
          clauses.push("w.type = ?");
          params.push(options.type);
        }
        if (options.lane) {
          clauses.push("w.lane = ?");
          params.push(options.lane);
        }
        const sql = `SELECT w.* FROM work_items w WHERE ${clauses.join(" AND ")} ORDER BY w.priority ASC, w.created_at ASC`;
        const result = await db.prepare(sql).bind(...params).all();
        return result.results.map((row) => mapWorkItemRow(row));
      })
    );
    items = chunkResults.flat();
    if (chunks.length > 1) {
      items.sort(
        (a, b) =>
          a.priority - b.priority ||
          (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)
      );
    }
  } else {
    const clauses = [
      "w.project_id = ?",
      "w.status = 'backlog'",
      `NOT EXISTS (
        SELECT 1 FROM work_item_dependencies d
        JOIN work_items b ON b.id = d.blocker_id
        WHERE d.blocked_id = w.id AND b.status != 'done'
      )`,
    ];
    const params: Array<string | number> = [options.projectId];

    if (options.type) {
      clauses.push("w.type = ?");
      params.push(options.type);
    }
    if (options.lane) {
      clauses.push("w.lane = ?");
      params.push(options.lane);
    }

    const sql = `SELECT w.* FROM work_items w WHERE ${clauses.join(" AND ")} ORDER BY w.priority ASC, w.created_at ASC`;
    const result = await db.prepare(sql).bind(...params).all();
    items = result.results.map((row) => mapWorkItemRow(row));
  }

  const filtered = options.label
    ? items.filter((item) => item.labels.includes(options.label ?? ""))
    : items;

  return filtered.slice(0, effectiveLimit);
}

const SQL_IN_CHUNK_SIZE = 90;

export function chunkIds(values: readonly string[], size = SQL_IN_CHUNK_SIZE): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

export async function listCandidateReviewItems(
  db: D1Database,
  options: {
    projectId: string;
    focus?: string;
    lane?: string;
    limit?: number;
    maxErrorRetries?: number;
    workItemIds?: string[];
  }
): Promise<WorkerReviewTicket[]> {
  await getProjectById(db, options.projectId);
  const focus = options.focus?.trim() || DEFAULT_REVIEW_FOCUS;
  const effectiveLimit = Math.min(100, Math.max(1, options.limit ?? 50));
  const maxErrorRetries = options.maxErrorRetries ?? DEFAULT_REVIEW_MAX_ERROR_RETRIES;

  if (options.workItemIds !== undefined && options.workItemIds.length === 0) {
    return [];
  }

  let candidateItems: WorkItemRecord[];
  if (options.workItemIds !== undefined) {
    const requestedIds = Array.from(new Set(options.workItemIds));
    const chunks = chunkIds(requestedIds);
    const chunkResults = await Promise.all(
      chunks.map(async (chunk) => {
        const placeholders = chunk.map(() => "?").join(", ");
        const clauses = ["project_id = ?", "status = 'in_review'", `id IN (${placeholders})`];
        const params: string[] = [options.projectId, ...chunk];
        if (options.lane) {
          clauses.push("lane = ?");
          params.push(options.lane);
        }
        const sql = `SELECT * FROM work_items WHERE ${clauses.join(" AND ")} ORDER BY priority ASC, created_at ASC`;
        const res = await db.prepare(sql).bind(...params).all();
        return res.results.map((row) => mapWorkItemRow(row));
      })
    );
    candidateItems = chunkResults.flat();
    if (chunks.length > 1) {
      candidateItems.sort(
        (a, b) =>
          a.priority - b.priority ||
          (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)
      );
    }
  } else {
    const clauses = ["project_id = ?", "status = 'in_review'"];
    const params: string[] = [options.projectId];
    if (options.lane) {
      clauses.push("lane = ?");
      params.push(options.lane);
    }
    const sql = `SELECT * FROM work_items WHERE ${clauses.join(" AND ")} ORDER BY priority ASC, created_at ASC`;
    const res = await db.prepare(sql).bind(...params).all();
    candidateItems = res.results.map((row) => mapWorkItemRow(row));
  }

  if (candidateItems.length === 0) {
    return [];
  }

  const candidateIdChunks = chunkIds(candidateItems.map((item) => item.id));
  const [openPrBatches, checkpointBatches, verdictBatches] = await Promise.all([
    Promise.all(
      candidateIdChunks.map(async (chunk) => {
        const placeholders = chunk.map(() => "?").join(", ");
        const res = await db
          .prepare(
            `SELECT * FROM pull_request_links
             WHERE work_item_id IN (${placeholders}) AND pr_state = 'open'
             ORDER BY last_synced_at DESC, id DESC`
          )
          .bind(...chunk)
          .all();
        return res.results.map((raw) => PullRequestLinkRowSchema.parse(raw));
      })
    ),
    Promise.all(
      candidateIdChunks.map(async (chunk) => {
        const placeholders = chunk.map(() => "?").join(", ");
        const res = await db
          .prepare(
            `SELECT * FROM agent_checkpoints
             WHERE work_item_id IN (${placeholders})
               AND git_head_sha IS NOT NULL AND git_head_sha != ''
             ORDER BY created_at DESC, id DESC`
          )
          .bind(...chunk)
          .all();
        return res.results.map((raw) => CheckpointRowSchema.parse(raw));
      })
    ),
    Promise.all(
      candidateIdChunks.map(async (chunk) => {
        const placeholders = chunk.map(() => "?").join(", ");
        const res = await db
          .prepare(
            `SELECT * FROM review_verdicts
             WHERE work_item_id IN (${placeholders}) AND focus = ?
             ORDER BY created_at DESC, id DESC`
          )
          .bind(...chunk, focus)
          .all();
        return res.results.map((raw) => ReviewVerdictRowSchema.parse(raw));
      })
    ),
  ]);

  const latestOpenPrByItem = new Map<string, z.infer<typeof PullRequestLinkRowSchema>>();
  for (const rows of openPrBatches) {
    for (const row of rows) {
      if (row.head_sha.trim().length === 0 || latestOpenPrByItem.has(row.work_item_id)) {
        continue;
      }
      latestOpenPrByItem.set(row.work_item_id, row);
    }
  }

  const latestCheckpointByItem = new Map<string, z.infer<typeof CheckpointRowSchema>>();
  for (const rows of checkpointBatches) {
    for (const row of rows) {
      if (
        !row.git_head_sha ||
        row.git_head_sha.trim().length === 0 ||
        latestCheckpointByItem.has(row.work_item_id)
      ) {
        continue;
      }
      latestCheckpointByItem.set(row.work_item_id, row);
    }
  }

  const verdictsByItem = new Map<string, Array<z.infer<typeof ReviewVerdictRowSchema>>>();
  for (const rows of verdictBatches) {
    for (const row of rows) {
      const list = verdictsByItem.get(row.work_item_id) ?? [];
      list.push(row);
      verdictsByItem.set(row.work_item_id, list);
    }
  }

  const tickets: WorkerReviewTicket[] = [];
  for (const item of candidateItems) {
    if (item.status !== "in_review") {
      continue;
    }

    const openPr = latestOpenPrByItem.get(item.id);
    const checkpoint = latestCheckpointByItem.get(item.id);
    const headSha = openPr?.head_sha.trim() || checkpoint?.git_head_sha?.trim() || "";
    if (!headSha) {
      continue;
    }

    const itemVerdicts = verdictsByItem.get(item.id) ?? [];
    let hasTerminalVerdict = false;
    let errorCountForSha = 0;
    let lastReviewedSha: string | null = null;

    for (const v of itemVerdicts) {
      if (lastReviewedSha === null && v.verdict !== "error") {
        lastReviewedSha = v.reviewed_sha;
      }
      if (v.reviewed_sha.trim() === headSha) {
        if (v.verdict === "pass" || v.verdict === "block") {
          hasTerminalVerdict = true;
          break;
        }
        if (v.verdict === "error") {
          errorCountForSha += 1;
        }
      }
    }

    if (hasTerminalVerdict || errorCountForSha >= maxErrorRetries) {
      continue;
    }

    tickets.push(
      WorkerReviewTicketSchema.parse({
        workItemId: item.id,
        itemKey: item.itemKey,
        title: item.title,
        type: item.type,
        status: item.status,
        priority: item.priority,
        lane: item.lane,
        targetRepoId: item.targetRepoId,
        labels: item.labels,
        focus,
        headSha,
        branchName: openPr?.branch_name ?? checkpoint?.git_branch ?? null,
        prNumber: openPr?.pr_number ?? null,
        prUrl: openPr?.pr_url ?? null,
        lastReviewedSha,
      })
    );

    if (tickets.length >= effectiveLimit) {
      break;
    }
  }

  return tickets;
}

export interface SearchWorkItemResult extends WorkItemRecord {
  pullRequests?: PullRequestLinkRecord[];
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export async function searchWorkItems(
  db: D1Database,
  options: {
    projectId: string;
    query?: string;
    lane?: string;
    status?: WorkItemStatus;
    type?: WorkItemType;
    includePrs?: boolean;
    limit?: number;
  }
): Promise<SearchWorkItemResult[]> {
  await getProjectById(db, options.projectId);
  const effectiveLimit = Math.min(100, Math.max(1, options.limit ?? 50));

  const clauses = ["project_id = ?"];
  const params: Array<string | number> = [options.projectId];

  if (options.lane) {
    clauses.push("lane = ?");
    params.push(options.lane);
  }
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.type) {
    clauses.push("type = ?");
    params.push(options.type);
  }
  if (options.query && options.query.trim().length > 0) {
    const pattern = `%${escapeLikePattern(options.query.trim().toLowerCase())}%`;
    clauses.push(
      "(LOWER(item_key) LIKE ? ESCAPE '\\' OR LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(spec_markdown) LIKE ? ESCAPE '\\' OR LOWER(labels_json) LIKE ? ESCAPE '\\')"
    );
    params.push(pattern, pattern, pattern, pattern);
  }

  params.push(effectiveLimit);
  const sql = `SELECT * FROM work_items WHERE ${clauses.join(" AND ")} ORDER BY priority ASC, updated_at DESC LIMIT ?`;
  const result = await db.prepare(sql).bind(...params).all();
  const items = result.results.map((row) => mapWorkItemRow(row));

  if (!options.includePrs || items.length === 0) {
    return items;
  }

  const prsByItemId = new Map<string, PullRequestLinkRecord[]>();
  const prsRes = await db
    .prepare(
      `SELECT p.*
       FROM pull_request_links p
       JOIN work_items w ON w.id = p.work_item_id
       WHERE w.project_id = ?
       ORDER BY p.last_synced_at DESC`
    )
    .bind(options.projectId)
    .all();

  for (const raw of prsRes.results) {
    const pr = mapPullRequestRow(raw);
    const list = prsByItemId.get(pr.workItemId) ?? [];
    list.push(pr);
    prsByItemId.set(pr.workItemId, list);
  }

  return items.map((item) => ({
    ...item,
    pullRequests: prsByItemId.get(item.id) ?? [],
  }));
}

export async function recordWorkItemMedia(
  db: D1Database,
  env: Env,
  input: {
    workItemId: string;
    actorId: string;
    label: string;
    pairGroup?: string | null;
    pairRole?: "before" | "after" | null;
    contentType: string;
    bytes: ArrayBuffer;
  }
): Promise<WorkItemMediaRecord> {
  const workItem = await getWorkItemById(db, input.workItemId);
  if (input.pairRole && !input.pairGroup) {
    throw new DomainError("BAD_REQUEST", "pairGroup is required when pairRole is provided");
  }

  const digestBuffer = await crypto.subtle.digest("SHA-256", input.bytes);
  const preSha256 = Array.from(new Uint8Array(digestBuffer), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("");

  if (input.pairGroup) {
    const dupRow = await db
      .prepare(
        "SELECT id FROM work_item_media WHERE work_item_id = ? AND pair_group = ? AND sha256 = ? LIMIT 1"
      )
      .bind(input.workItemId, input.pairGroup, preSha256)
      .first();
    if (dupRow) {
      throw new DomainError(
        "CONFLICT",
        `Byte-identical media already exists for pairGroup '${input.pairGroup}'`
      );
    }
  }

  const stored = await putPublicMediaArtifact(
    env.ARTIFACTS_BUCKET,
    input.workItemId,
    input.contentType,
    input.bytes
  );

  const id = generateUlid();
  const createdAt = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO work_item_media (
        id, work_item_id, actor_id, label, pair_group, pair_role,
        r2_key, content_type, byte_size, sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      input.workItemId,
      input.actorId,
      input.label,
      input.pairGroup ?? null,
      input.pairRole ?? null,
      stored.key,
      stored.contentType,
      stored.byteSize,
      stored.sha256,
      createdAt
    )
    .run();

  const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
  const formatted = formatBoardEventLine(
    {
      kind: "media_uploaded",
      projectId: workItem.projectId,
      workItemId: workItem.id,
      itemKey: workItem.itemKey,
      mediaId: id,
      label: input.label,
      r2Key: stored.key,
      lane: workItem.lane,
      timestamp: createdAt,
    },
    { lane: workItem.lane, itemKey: workItem.itemKey }
  );
  await stub.recordProjectEvent({
    projectId: workItem.projectId,
    lane: formatted.lane,
    source: formatted.source,
    workItemId: workItem.id,
    eventType: formatted.eventType,
    eventLine: formatted.eventLine,
    payload: {
      mediaId: id,
      label: input.label,
      r2Key: stored.key,
      pairGroup: input.pairGroup ?? null,
      pairRole: input.pairRole ?? null,
    },
    timestamp: createdAt,
  });

  return {
    id,
    workItemId: input.workItemId,
    actorId: input.actorId,
    label: input.label,
    pairGroup: input.pairGroup ?? null,
    pairRole: input.pairRole ?? null,
    r2Key: stored.key,
    url: buildPublicMediaUrl(env, stored.key),
    contentType: stored.contentType,
    byteSize: stored.byteSize,
    sha256: stored.sha256,
    createdAt,
  };
}

const DepSummaryRowSchema = z.object({
  id: z.string(),
  item_key: z.string(),
  title: z.string(),
  status: WorkItemRowSchema.shape.status,
});

function mapWorkItemSummaryRef(raw: unknown): {
  id: string;
  itemKey: string;
  title: string;
  status: WorkItemStatus;
} {
  const row = DepSummaryRowSchema.parse(raw);
  return {
    id: row.id,
    itemKey: row.item_key,
    title: row.title,
    status: row.status,
  };
}

export interface TaskContextFinding {
  id: string;
  actorId: string;
  verdict: ReviewFinding["verdict"];
  verdictId: string | null;
  ruleName: string | null;
  filePath: string | null;
  lineNumber: number | null;
  severity: ReviewFinding["severity"];
  body: string;
  createdAt: string;
}

export interface TaskContext {
  workItem: {
    id: string;
    projectId: string;
    itemKey: string;
    permalink: string;
    parentId: string | null;
    type: WorkItemType;
    title: string;
    status: WorkItemStatus;
    priority: number;
    labels: string[];
    lane: string | null;
    isBrief: boolean;
    externalWait: WorkItemRecord["externalWait"];
    budget: WorkItemBudget;
    attemptsUsed: number;
    fixRoundsUsed: number;
    turnsUsed: number;
    costUsdUsed: number;
    targetRepoId: string | null;
    activeLeaseActorId: string | null;
    activeFencingToken: number;
    leaseExpiresAt: string | null;
    createdAt: string;
    updatedAt: string;
  };
  lane: string | null;
  isBrief: boolean;
  externalWait: WorkItemRecord["externalWait"];
  specMarkdown: string;
  acceptanceCriteria: string[];
  specFeedback: string | null;
  recentCheckpoints: Array<{
    id: string;
    fencingToken: number;
    actorId: string;
    summary: string;
    decisions: string[];
    filesTouched: string[];
    gitBranch: string | null;
    gitHeadSha: string | null;
    nextStep: string;
    artifactR2Key: string | null;
    createdAt: string;
  }>;
  blockers: Array<{
    id: string;
    itemKey: string;
    title: string;
    status: WorkItemStatus;
  }>;
  blockedItems: Array<{
    id: string;
    itemKey: string;
    title: string;
    status: WorkItemStatus;
  }>;
  pullRequests: PullRequestLinkRecord[];
  unresolvedFindings: TaskContextFinding[];
  reviewVerdicts: ReviewVerdictRecord[];
  lastReviewedSha: string | null;
  openBlockers: TaskContextFinding[];
  media: WorkItemMediaRecord[];
  fencedComments: string[];
  artifactUris: Array<{
    r2Key: string;
    uri: string;
  }>;
  approxTokenCount: number;
}

function toArtifactUri(r2Key: string): { r2Key: string; uri: string } {
  const normalized = r2Key.startsWith("artifacts/") ? r2Key.slice("artifacts/".length) : r2Key;
  return {
    r2Key,
    uri: `/api/v1/artifacts/${normalized}`,
  };
}

export async function buildTaskContext(
  db: D1Database,
  idOrKey: string,
  artifactsBucket?: R2Bucket,
  mediaUrlEnv?: { R2_PUBLIC_HOST?: string; APP_BASE_URL?: string }
): Promise<TaskContext> {
  const item = await getWorkItemByIdOrKey(db, idOrKey);

  const [
    checkpointsRes,
    blockersRes,
    blockedRes,
    prsRes,
    findingsRes,
    verdictsRes,
    mediaRes,
    verificationListing,
  ] = await Promise.all([
    db
      .prepare(
        "SELECT * FROM agent_checkpoints WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 3"
      )
      .bind(item.id)
      .all(),
    db
      .prepare(
        `SELECT w.id, w.item_key, w.title, w.status
         FROM work_item_dependencies d
         JOIN work_items w ON w.id = d.blocker_id
         WHERE d.blocked_id = ?
         ORDER BY w.priority ASC, w.created_at ASC`
      )
      .bind(item.id)
      .all(),
    db
      .prepare(
        `SELECT w.id, w.item_key, w.title, w.status
         FROM work_item_dependencies d
         JOIN work_items w ON w.id = d.blocked_id
         WHERE d.blocker_id = ?
         ORDER BY w.priority ASC, w.created_at ASC`
      )
      .bind(item.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM pull_request_links WHERE work_item_id = ? ORDER BY last_synced_at DESC"
      )
      .bind(item.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM review_findings WHERE work_item_id = ? AND is_resolved = 0 ORDER BY created_at DESC, id DESC LIMIT 15"
      )
      .bind(item.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM review_verdicts WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 20"
      )
      .bind(item.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM work_item_media WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 20"
      )
      .bind(item.id)
      .all(),
    artifactsBucket
      ? artifactsBucket.list({
          prefix: `artifacts/${item.id}/verification-`,
          limit: 5,
        })
      : Promise.resolve(null),
  ]);

  const recentCheckpoints = checkpointsRes.results.map((raw) => {
    const row = CheckpointRowSchema.parse(raw);
    return {
      id: row.id,
      fencingToken: row.fencing_token,
      actorId: row.actor_id,
      summary: truncateToTokenBudget(row.summary, 600),
      decisions: parseJsonWithSchema(
        row.decisions_json,
        StringArraySchema,
        "agent_checkpoints.decisions_json"
      ),
      filesTouched: parseJsonWithSchema(
        row.files_touched_json,
        StringArraySchema,
        "agent_checkpoints.files_touched_json"
      ),
      gitBranch: row.git_branch,
      gitHeadSha: row.git_head_sha,
      nextStep: truncateToTokenBudget(row.next_step, 300),
      artifactR2Key: row.artifact_r2_key,
      createdAt: row.created_at,
    };
  });

  const blockers = blockersRes.results.map((raw) => mapWorkItemSummaryRef(raw));

  const blockedItems = blockedRes.results.map((raw) => mapWorkItemSummaryRef(raw));

  const pullRequests = prsRes.results.map((raw) => mapPullRequestRow(raw));
  const reviewVerdicts = verdictsRes.results.map((raw) => {
    const mapped = mapReviewVerdictRow(raw);
    return {
      ...mapped,
      summary: truncateToTokenBudget(mapped.summary, 400),
    };
  });
  const media = mediaRes.results.map((raw) => mapWorkItemMediaRow(raw, mediaUrlEnv));

  const lastReviewedSha =
    reviewVerdicts.find((v) => v.verdict === "pass" || v.verdict === "block")?.reviewedSha ?? null;
  const latestBlockVerdict = reviewVerdicts.find((v) => v.verdict === "block") ?? null;

  const unresolvedFindings: TaskContextFinding[] = [];
  const fencedComments: string[] = [];

  for (const raw of findingsRes.results) {
    const row = ReviewFindingRowSchema.parse(raw);
    const boundedBody = truncateToTokenBudget(row.body, 500);
    const isExternalVcsComment = isExternalVcsActorId(row.actor_id);
    if (isExternalVcsComment) {
      fencedComments.push(fenceUntrustedGitHubText(boundedBody));
    }
    unresolvedFindings.push({
      id: row.id,
      actorId: row.actor_id,
      verdict: row.verdict,
      verdictId: row.verdict_id ?? null,
      ruleName: row.rule_name ?? null,
      filePath: row.file_path,
      lineNumber: row.line_number,
      severity: row.severity,
      body: isExternalVcsComment ? fenceUntrustedGitHubText(boundedBody) : boundedBody,
      createdAt: row.created_at,
    });
  }

  const openBlockers = unresolvedFindings.filter(
    (f) =>
      f.verdict === "changes_requested" ||
      (latestBlockVerdict !== null && f.verdictId === latestBlockVerdict.id)
  );

  const seenArtifacts = new Set<string>();
  const artifactUris: Array<{ r2Key: string; uri: string }> = [];
  for (const cp of recentCheckpoints) {
    if (cp.artifactR2Key && !seenArtifacts.has(cp.artifactR2Key)) {
      seenArtifacts.add(cp.artifactR2Key);
      artifactUris.push(toArtifactUri(cp.artifactR2Key));
    }
  }
  for (const pr of pullRequests) {
    if (pr.verificationR2Key && !seenArtifacts.has(pr.verificationR2Key)) {
      seenArtifacts.add(pr.verificationR2Key);
      artifactUris.push(toArtifactUri(pr.verificationR2Key));
    }
  }
  if (verificationListing) {
    for (const obj of verificationListing.objects) {
      if (!seenArtifacts.has(obj.key)) {
        seenArtifacts.add(obj.key);
        artifactUris.push(toArtifactUri(obj.key));
      }
    }
  }

  let specMarkdown = truncateToTokenBudget(item.specMarkdown, 4000);
  const context: TaskContext = {
    workItem: {
      id: item.id,
      projectId: item.projectId,
      itemKey: item.itemKey,
      permalink: buildWorkItemPermalink(mediaUrlEnv ?? {}, item.itemKey),
      parentId: item.parentId,
      type: item.type,
      title: item.title,
      status: item.status,
      priority: item.priority,
      labels: item.labels,
      lane: item.lane,
      isBrief: item.isBrief,
      externalWait: item.externalWait,
      budget: item.budget,
      attemptsUsed: item.attemptsUsed,
      fixRoundsUsed: item.fixRoundsUsed,
      turnsUsed: item.turnsUsed,
      costUsdUsed: item.costUsdUsed,
      targetRepoId: item.targetRepoId,
      activeLeaseActorId: item.activeLeaseActorId,
      activeFencingToken: item.activeFencingToken,
      leaseExpiresAt: item.leaseExpiresAt,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    },
    lane: item.lane,
    isBrief: item.isBrief,
    externalWait: item.externalWait,
    specMarkdown,
    acceptanceCriteria: item.acceptanceCriteria,
    specFeedback: item.specFeedback,
    recentCheckpoints,
    blockers,
    blockedItems,
    pullRequests,
    unresolvedFindings,
    reviewVerdicts,
    lastReviewedSha,
    openBlockers,
    media,
    fencedComments,
    artifactUris,
    approxTokenCount: Math.ceil(MAX_CONTEXT_CHARS / 4),
  };

  let serializedLength = JSON.stringify(context).length;
  for (let i = 0; i < 4 && serializedLength > MAX_CONTEXT_CHARS && specMarkdown.length > 200; i += 1) {
    const excess = serializedLength - MAX_CONTEXT_CHARS;
    const targetSpecMax = Math.max(200, specMarkdown.length - excess);
    specMarkdown = truncateToTokenBudget(specMarkdown, targetSpecMax);
    context.specMarkdown = specMarkdown;
    serializedLength = JSON.stringify(context).length;
  }

  context.approxTokenCount = Math.ceil(serializedLength / 4);
  return context;
}

const ReviewVerdictSummaryRowSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  actor_id: z.string(),
  focus: z.string(),
  is_advisory: z.number(),
  verdict: ReviewGateVerdictSchema,
  reviewed_sha: z.string(),
  summary: z.string(),
  created_at: z.string(),
  blocker_count: z.number().int().nonnegative(),
});

function normalizeVerdictSummary(raw: string): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_VERDICT_SUMMARY_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_VERDICT_SUMMARY_LENGTH - 1).trimEnd()}…`;
}

export async function getLatestVerdictsByProject(
  db: D1Database,
  projectId: string,
  workItemIds?: readonly string[]
): Promise<Record<string, ReviewVerdictSummary[]>> {
  let chunks: Array<string[] | null>;
  if (workItemIds !== undefined) {
    const uniqueIds = Array.from(new Set(workItemIds));
    if (uniqueIds.length === 0) {
      return {};
    }
    chunks = chunkIds(uniqueIds);
  } else {
    chunks = [null];
  }

  const chunkResults = await Promise.all(
    chunks.map(async (chunk) => {
      const clauses = ["w.project_id = ?"];
      const params: string[] = [projectId];
      if (chunk !== null) {
        const placeholders = chunk.map(() => "?").join(", ");
        clauses.push(`rv.work_item_id IN (${placeholders})`);
        params.push(...chunk);
      }
      const res = await db
        .prepare(
          `SELECT
             rv.id,
             rv.work_item_id,
             rv.actor_id,
             rv.focus,
             rv.is_advisory,
             rv.verdict,
             rv.reviewed_sha,
             rv.summary,
             rv.created_at,
             COUNT(rf.id) AS blocker_count
           FROM review_verdicts rv
           JOIN work_items w ON w.id = rv.work_item_id
           LEFT JOIN review_findings rf
             ON rf.verdict_id = rv.id
             AND (rf.verdict = 'changes_requested' OR rf.severity IN ('error', 'critical'))
           WHERE ${clauses.join(" AND ")}
           GROUP BY
             rv.id,
             rv.work_item_id,
             rv.actor_id,
             rv.focus,
             rv.is_advisory,
             rv.verdict,
             rv.reviewed_sha,
             rv.summary,
             rv.created_at
           ORDER BY rv.created_at DESC, rv.id DESC`
        )
        .bind(...params)
        .all();
      return res.results.map((raw) => ReviewVerdictSummaryRowSchema.parse(raw));
    })
  );

  const rows = chunkResults.flat();
  if (chunks.length > 1) {
    rows.sort((a, b) => {
      if (a.created_at !== b.created_at) {
        return a.created_at < b.created_at ? 1 : -1;
      }
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
  }

  const seenFocusByItem = new Map<string, Set<string>>();
  const grouped = new Map<string, ReviewVerdictSummary[]>();

  for (const row of rows) {
    let seenFocuses = seenFocusByItem.get(row.work_item_id);
    if (!seenFocuses) {
      seenFocuses = new Set<string>();
      seenFocusByItem.set(row.work_item_id, seenFocuses);
    }
    if (seenFocuses.has(row.focus)) {
      continue;
    }
    seenFocuses.add(row.focus);

    const summary: ReviewVerdictSummary = {
      id: row.id,
      workItemId: row.work_item_id,
      focus: row.focus,
      verdict: row.verdict,
      isAdvisory: row.is_advisory === 1,
      reviewedSha: row.reviewed_sha,
      actorId: row.actor_id,
      summary: normalizeVerdictSummary(row.summary),
      blockerCount: row.blocker_count,
      createdAt: row.created_at,
    };

    let list = grouped.get(row.work_item_id);
    if (!list) {
      list = [];
      grouped.set(row.work_item_id, list);
    }
    list.push(summary);
  }

  const result: Record<string, ReviewVerdictSummary[]> = {};
  for (const [workItemId, summaries] of grouped) {
    summaries.sort(
      (a, b) =>
        Number(a.isAdvisory) - Number(b.isAdvisory) || a.focus.localeCompare(b.focus)
    );
    result[workItemId] = summaries;
  }

  return result;
}

function mapReviewLeaseRow(rawRow: unknown): ActiveReviewLease {
  const row = ReviewLeaseRowSchema.parse(rawRow);
  return {
    leaseId: row.lease_id,
    workItemId: row.work_item_id,
    focus: row.focus,
    reviewedSha: row.reviewed_sha,
    actorId: row.actor_id,
    expiresAt: new Date(row.expires_at_ms).toISOString(),
  };
}

function attachReviewLeasesFromList(
  items: WorkItemRecord[],
  leases: readonly ActiveReviewLease[]
): WorkItemRecord[] {
  if (items.length === 0) {
    return items;
  }
  const byWorkItemId = new Map<string, ActiveReviewLease[]>();
  for (const lease of leases) {
    let list = byWorkItemId.get(lease.workItemId);
    if (!list) {
      list = [];
      byWorkItemId.set(lease.workItemId, list);
    }
    list.push(lease);
  }
  return items.map((item) => ({
    ...item,
    reviewLeases: byWorkItemId.get(item.id) ?? [],
  }));
}

export async function listActiveReviewLeasesForProject(
  db: D1Database,
  projectId: string,
  nowMs = Date.now()
): Promise<ActiveReviewLease[]> {
  const res = await db
    .prepare(
      `SELECT * FROM review_leases
       WHERE project_id = ? AND expires_at_ms > ?
       ORDER BY focus ASC, expires_at_ms ASC`
    )
    .bind(projectId, nowMs)
    .all();
  return res.results.map((raw) => mapReviewLeaseRow(raw));
}

export async function attachActiveReviewLeases(
  db: D1Database,
  items: WorkItemRecord[],
  nowMs = Date.now()
): Promise<WorkItemRecord[]> {
  if (items.length === 0) {
    return items;
  }
  const uniqueIds = Array.from(new Set(items.map((item) => item.id)));
  const chunks = chunkIds(uniqueIds);
  const chunkResults = await Promise.all(
    chunks.map(async (chunk) => {
      const placeholders = chunk.map(() => "?").join(", ");
      const res = await db
        .prepare(
          `SELECT * FROM review_leases
           WHERE work_item_id IN (${placeholders}) AND expires_at_ms > ?
           ORDER BY focus ASC, expires_at_ms ASC`
        )
        .bind(...chunk, nowMs)
        .all();
      return res.results.map((raw) => mapReviewLeaseRow(raw));
    })
  );
  return attachReviewLeasesFromList(items, chunkResults.flat());
}

export async function getProjectBoard(
  db: D1Database,
  projectId: string
): Promise<{
  project: ProjectRecord;
  items: WorkItemRecord[];
  columns: Record<WorkItemStatus, WorkItemRecord[]>;
  countsByStatus: Record<WorkItemStatus, number>;
  verdictsByWorkItemId: Record<string, ReviewVerdictSummary[]>;
  usageByWorkItemId: Record<string, UsageSummary>;
}> {
  const [project, rawItems, verdictsByWorkItemId, activeLeases, usageAggRes] = await Promise.all([
    getProjectById(db, projectId),
    listWorkItems(db, projectId),
    getLatestVerdictsByProject(db, projectId),
    listActiveReviewLeasesForProject(db, projectId),
    db
      .prepare(
        `SELECT work_item_id,
                cost_source,
                COUNT(*) AS run_count,
                COALESCE(SUM(turns_delta), 0) AS turns_used,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                COALESCE(SUM(cost_usd_delta), 0.0) AS cost_usd_used
         FROM agent_usage_events
         WHERE project_id = ?
         GROUP BY work_item_id, cost_source`
      )
      .bind(projectId)
      .all(),
  ]);
  const items = attachReviewLeasesFromList(rawItems, activeLeases);

  const usageByWorkItemId: Record<string, UsageSummary> = {};
  for (const raw of usageAggRes.results) {
    const row = WorkItemUsageAggRowSchema.parse(raw);
    let itemUsage = usageByWorkItemId[row.work_item_id];
    if (!itemUsage) {
      itemUsage = createEmptyUsageSummary();
      usageByWorkItemId[row.work_item_id] = itemUsage;
    }
    accumulateUsageSummary(itemUsage, row);
  }

  const columns: Record<WorkItemStatus, WorkItemRecord[]> = {
    backlog: [],
    specifying: [],
    awaiting_spec_approval: [],
    ready: [],
    leased: [],
    in_progress: [],
    awaiting_external: [],
    in_review: [],
    changes_requested: [],
    awaiting_human_approval: [],
    blocked: [],
    done: [],
    quarantined: [],
    canceled: [],
  };

  const countsByStatus = createEmptyStatusCounts();

  for (const item of items) {
    columns[item.status].push(item);
    countsByStatus[item.status] += 1;
  }

  return {
    project,
    items,
    columns,
    countsByStatus,
    verdictsByWorkItemId,
    usageByWorkItemId,
  };
}

const EdgeRowSchema = z.object({
  blocker_id: z.string(),
  blocked_id: z.string(),
});

export async function getProjectDag(
  db: D1Database,
  projectId: string
): Promise<{
  projectId: string;
  nodes: Array<{
    id: string;
    itemKey: string;
    title: string;
    status: WorkItemStatus;
    priority: number;
    type: WorkItemType;
  }>;
  edges: DagEdge[];
  metrics: DagMetrics;
}> {
  const items = await listWorkItems(db, projectId);
  const edgesRes = await db
    .prepare(
      `SELECT d.blocker_id, d.blocked_id
       FROM work_item_dependencies d
       JOIN work_items w1 ON w1.id = d.blocker_id
       JOIN work_items w2 ON w2.id = d.blocked_id
       WHERE w1.project_id = ? AND w2.project_id = ?`
    )
    .bind(projectId, projectId)
    .all();

  const edges: DagEdge[] = edgesRes.results.map((raw) => {
    const row = EdgeRowSchema.parse(raw);
    return {
      blockerId: row.blocker_id,
      blockedId: row.blocked_id,
    };
  });

  const nodes = items.map((item) => ({
    id: item.id,
    itemKey: item.itemKey,
    title: item.title,
    status: item.status,
    priority: item.priority,
    type: item.type,
  }));

  const metrics = computeDagMetrics(nodes, edges);

  return {
    projectId,
    nodes,
    edges,
    metrics,
  };
}

const CountRowSchema = z.object({
  cnt: z.number(),
});

const VcsIntegrationMetaRowSchema = z.object({
  provider: VcsProviderIdSchema,
  enabled: z.number(),
  config_json: z.string().nullable().optional(),
});

const VcsMergeMethodConfigSchema = z.object({
  mergeMethod: VcsMergeMethodSchema.optional().default("SQUASH"),
});

const OpenPrWithRepoRowSchema = PullRequestLinkRowSchema.extend({
  repo_project_id: z.string(),
  repo_provider: z.string().nullable().optional(),
  repo_owner: z.string(),
  repo_name: z.string(),
  repo_default_branch: z.string(),
  repo_installation_id: z.number(),
  repo_auto_merge_enabled: z.number(),
});

function parseDefaultMergeMethod(configJson: string | null | undefined): VcsMergeMethod {
  if (!configJson) {
    return "SQUASH";
  }
  try {
    return parseJsonWithSchema(
      configJson,
      VcsMergeMethodConfigSchema,
      "project_vcs_integrations.config_json"
    ).mergeMethod;
  } catch {
    return "SQUASH";
  }
}

/** Counts pending approval gates for a work item from D1. */
export async function countPendingApprovalGates(
  db: D1Database,
  workItemId: string
): Promise<number> {
  const raw = await db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM approval_gates WHERE work_item_id = ? AND status = 'pending'"
    )
    .bind(workItemId)
    .first();
  return raw ? CountRowSchema.parse(raw).cnt : 0;
}

/** Evaluates required review verdicts and active review leases for a work item head SHA from D1. */
export async function getReviewReadinessForSha(
  db: D1Database,
  workItemId: string,
  headSha: string,
  nowMs: number = Date.now()
): Promise<{
  hasRequiredPassVerdictForSha: boolean;
  hasRequiredBlockVerdictForSha: boolean;
  activeReviewLeasesCountForSha: number;
}> {
  const [passRow, blockRow, activeLeaseRow] = await Promise.all([
    db
      .prepare(
        `SELECT 1 AS ok FROM review_verdicts
         WHERE work_item_id = ? AND reviewed_sha = ? AND is_advisory = 0 AND verdict = 'pass'
         LIMIT 1`
      )
      .bind(workItemId, headSha)
      .first(),
    db
      .prepare(
        `SELECT 1 AS blocked FROM review_verdicts
         WHERE work_item_id = ? AND reviewed_sha = ? AND is_advisory = 0 AND verdict = 'block'
         LIMIT 1`
      )
      .bind(workItemId, headSha)
      .first(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM review_leases
         WHERE work_item_id = ? AND reviewed_sha = ? AND expires_at_ms > ?`
      )
      .bind(workItemId, headSha, nowMs)
      .first(),
  ]);

  return {
    hasRequiredPassVerdictForSha: passRow !== null,
    hasRequiredBlockVerdictForSha: blockRow !== null,
    activeReviewLeasesCountForSha: activeLeaseRow
      ? CountRowSchema.parse(activeLeaseRow).cnt
      : 0,
  };
}

/** Loads authoritative merge eligibility, linked repository, and open PR link without reading VCS secrets. */
export async function loadWorkItemMergeEligibility(
  db: D1Database,
  workItem: WorkItemRecord,
  nowMs: number = Date.now()
): Promise<{
  eligibility: WorkItemMergeEligibility;
  repo: ProjectRepositoryRecord | null;
  prLink: PullRequestLinkRecord | null;
}> {
  const [rawOpenPr, rawIntegration, pendingApprovalGatesCount] = await Promise.all([
    db
      .prepare(
        `SELECT
           l.id, l.work_item_id, l.repo_id, l.pr_number, l.pr_url, l.branch_name,
           l.head_sha, l.pr_state, l.ci_status, l.verification_r2_key, l.last_synced_at,
           r.project_id AS repo_project_id,
           r.provider AS repo_provider,
           r.github_owner AS repo_owner,
           r.github_repo AS repo_name,
           r.default_branch AS repo_default_branch,
           r.installation_id AS repo_installation_id,
           r.auto_merge_enabled AS repo_auto_merge_enabled
         FROM pull_request_links l
         INNER JOIN project_repositories r ON r.id = l.repo_id
         WHERE l.work_item_id = ? AND l.pr_state = 'open' AND r.project_id = ?
         ORDER BY l.last_synced_at DESC
         LIMIT 1`
      )
      .bind(workItem.id, workItem.projectId)
      .first(),
    db
      .prepare(
        "SELECT provider, enabled, config_json FROM project_vcs_integrations WHERE project_id = ? LIMIT 1"
      )
      .bind(workItem.projectId)
      .first(),
    countPendingApprovalGates(db, workItem.id),
  ]);

  const integrationRow = rawIntegration
    ? VcsIntegrationMetaRowSchema.parse(rawIntegration)
    : null;
  const vcsProvider = integrationRow ? integrationRow.provider : "none";
  const vcsEnabled = integrationRow
    ? integrationRow.provider !== "none" && integrationRow.enabled === 1
    : false;
  const defaultMergeMethod = parseDefaultMergeMethod(integrationRow?.config_json);

  let repo: ProjectRepositoryRecord | null = null;
  let prLink: PullRequestLinkRecord | null = null;
  let pr: WorkItemMergeEligibilityPr | null = null;

  if (rawOpenPr) {
    const row = OpenPrWithRepoRowSchema.parse(rawOpenPr);
    const provider =
      row.repo_provider === undefined || row.repo_provider === null
        ? "github"
        : ActiveVcsProviderIdSchema.parse(row.repo_provider);
    repo = {
      id: row.repo_id,
      projectId: row.repo_project_id,
      provider,
      owner: row.repo_owner,
      repo: row.repo_name,
      defaultBranch: row.repo_default_branch,
      installationId: row.repo_installation_id,
      autoMergeEnabled: row.repo_auto_merge_enabled === 1,
    };
    prLink = mapPullRequestRow(row);
    pr = {
      id: prLink.id,
      repoId: prLink.repoId,
      provider,
      owner: repo.owner,
      repo: repo.repo,
      branchName: prLink.branchName,
      defaultBranch: repo.defaultBranch,
      prNumber: prLink.prNumber,
      prUrl: prLink.prUrl,
      headSha: prLink.headSha,
      ciStatus: prLink.ciStatus,
      lastSyncedAt: prLink.lastSyncedAt,
      autoMergeEnabled: repo.autoMergeEnabled,
    };
  }

  const reviewReadiness = prLink
    ? await getReviewReadinessForSha(db, workItem.id, prLink.headSha, nowMs)
    : {
        hasRequiredPassVerdictForSha: false,
        hasRequiredBlockVerdictForSha: false,
        activeReviewLeasesCountForSha: 0,
      };

  const eligibility = evaluateMergeEligibility({
    workItemStatus: workItem.status,
    pr,
    pendingApprovalGatesCount,
    hasRequiredPassVerdictForSha: reviewReadiness.hasRequiredPassVerdictForSha,
    hasRequiredBlockVerdictForSha: reviewReadiness.hasRequiredBlockVerdictForSha,
    activeReviewLeasesCountForSha: reviewReadiness.activeReviewLeasesCountForSha,
    vcsProvider,
    vcsEnabled,
    defaultMergeMethod,
  });

  return { eligibility, repo, prLink };
}

export interface WorkItemDetail {
  workItem: WorkItemRecord;
  permalink: string;
  project: ProjectRecord;
  parent: { id: string; itemKey: string; title: string; status: WorkItemStatus } | null;
  children: Array<{ id: string; itemKey: string; title: string; status: WorkItemStatus }>;
  targetRepo: ProjectRepositoryRecord | null;
  checkpoints: AgentCheckpoint[];
  blockers: Array<{
    id: string;
    itemKey: string;
    title: string;
    status: WorkItemStatus;
  }>;
  blockedItems: Array<{
    id: string;
    itemKey: string;
    title: string;
    status: WorkItemStatus;
  }>;
  pullRequests: PullRequestLinkRecord[];
  reviewFindings: ReviewFinding[];
  reviewVerdicts: ReviewVerdictRecord[];
  media: WorkItemMediaRecord[];
  approvalGates: ApprovalGateRecord[];
  usageSummary: UsageSummary;
  usageEvents: AgentUsageEventRecord[];
  /** Machine-derived actions for the current state (actor-independent; UI applies permissions). */
  allowedActions: WorkItemAction[];
  mergeEligibility: WorkItemMergeEligibility;
  events: ProjectEventRecord[];
  trajectoryEvents: ProjectEventRecord[];
  roleMessages: RoleMessageRecord[];
  artifactUris: Array<{
    r2Key: string;
    uri: string;
  }>;
}

const TRAJECTORY_PLACEHOLDERS = TRAJECTORY_EVENT_TYPES.map(() => "?").join(", ");

export async function getWorkItemDetail(
  db: D1Database,
  idOrKey: string,
  artifactsBucket?: R2Bucket,
  mediaUrlEnv?: { R2_PUBLIC_HOST?: string; APP_BASE_URL?: string }
): Promise<WorkItemDetail> {
  const rawWorkItem = await getWorkItemByIdOrKey(db, idOrKey);
  const nowMs = Date.now();
  const [workItemWithLeases] = await attachActiveReviewLeases(db, [rawWorkItem], nowMs);
  const workItem = workItemWithLeases ?? rawWorkItem;
  const [
    project,
    parentRow,
    childrenRes,
    targetRepoRow,
    checkpointsRes,
    blockersRes,
    blockedRes,
    prsRes,
    findingsRes,
    verdictsRes,
    mediaRes,
    gatesRes,
    eventsRes,
    trajectoryEventsRes,
    roleMessagesRes,
    usageSummaryRes,
    usageEventsRes,
    verificationListing,
    mergeEligibilityResult,
  ] = await Promise.all([
    getProjectById(db, workItem.projectId),
    workItem.parentId
      ? db
          .prepare("SELECT id, item_key, title, status FROM work_items WHERE id = ? LIMIT 1")
          .bind(workItem.parentId)
          .first()
      : Promise.resolve(null),
    db
      .prepare(
        "SELECT id, item_key, title, status FROM work_items WHERE parent_id = ? ORDER BY priority ASC, created_at ASC LIMIT 100"
      )
      .bind(workItem.id)
      .all(),
    workItem.targetRepoId
      ? db
          .prepare("SELECT * FROM project_repositories WHERE id = ? AND project_id = ? LIMIT 1")
          .bind(workItem.targetRepoId, workItem.projectId)
          .first()
      : Promise.resolve(null),
    db
      .prepare(
        "SELECT * FROM agent_checkpoints WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 50"
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        `SELECT w.id, w.item_key, w.title, w.status
         FROM work_item_dependencies d
         JOIN work_items w ON w.id = d.blocker_id
         WHERE d.blocked_id = ?
         ORDER BY w.priority ASC, w.created_at ASC`
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        `SELECT w.id, w.item_key, w.title, w.status
         FROM work_item_dependencies d
         JOIN work_items w ON w.id = d.blocked_id
         WHERE d.blocker_id = ?
         ORDER BY w.priority ASC, w.created_at ASC`
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM pull_request_links WHERE work_item_id = ? ORDER BY last_synced_at DESC"
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM review_findings WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 50"
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM review_verdicts WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 30"
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM work_item_media WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 50"
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM approval_gates WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 20"
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM project_events WHERE project_id = ? AND work_item_id = ? ORDER BY seq DESC LIMIT 100"
      )
      .bind(workItem.projectId, workItem.id)
      .all(),
    db
      .prepare(
        `SELECT * FROM project_events
         WHERE project_id = ? AND work_item_id = ?
           AND event_type IN (${TRAJECTORY_PLACEHOLDERS})
         ORDER BY seq ASC
         LIMIT 200`
      )
      .bind(workItem.projectId, workItem.id, ...TRAJECTORY_EVENT_TYPES)
      .all(),
    db
      .prepare(
        "SELECT * FROM role_messages WHERE project_id = ? AND work_item_id = ? ORDER BY created_at DESC LIMIT 50"
      )
      .bind(workItem.projectId, workItem.id)
      .all(),
    db
      .prepare(
        `SELECT cost_source,
                COUNT(*) AS run_count,
                COALESCE(SUM(turns_delta), 0) AS turns_used,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                COALESCE(SUM(cost_usd_delta), 0.0) AS cost_usd_used
         FROM agent_usage_events
         WHERE work_item_id = ?
         GROUP BY cost_source`
      )
      .bind(workItem.id)
      .all(),
    db
      .prepare(
        "SELECT * FROM agent_usage_events WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 50"
      )
      .bind(workItem.id)
      .all(),
    artifactsBucket
      ? artifactsBucket.list({
          prefix: `artifacts/${workItem.id}/verification-`,
          limit: 5,
        })
      : Promise.resolve(null),
    loadWorkItemMergeEligibility(db, workItem, nowMs),
  ]);

  const parent = parentRow ? mapWorkItemSummaryRef(parentRow) : null;
  const children = childrenRes.results.map((raw) => mapWorkItemSummaryRef(raw));
  const targetRepo = targetRepoRow ? mapRepositoryRow(targetRepoRow) : null;
  const checkpoints = checkpointsRes.results.map((raw) => mapCheckpointRow(raw));
  const blockers = blockersRes.results.map((raw) => mapWorkItemSummaryRef(raw));
  const blockedItems = blockedRes.results.map((raw) => mapWorkItemSummaryRef(raw));
  const pullRequests = prsRes.results.map((raw) => mapPullRequestRow(raw));
  const reviewFindings = findingsRes.results.map((raw) => mapReviewFindingRow(raw));
  const reviewVerdicts = verdictsRes.results.map((raw) => mapReviewVerdictRow(raw));
  const media = mediaRes.results.map((raw) => mapWorkItemMediaRow(raw, mediaUrlEnv));
  const approvalGates = gatesRes.results.map((raw) => mapApprovalGateRow(raw));
  const events = eventsRes.results.map((raw) => mapProjectEventRow(raw));
  const trajectoryEvents = trajectoryEventsRes.results.map((raw) => mapProjectEventRow(raw));
  const roleMessages = roleMessagesRes.results.map((raw) => mapRoleMessageRow(raw));
  const usageSummary = createEmptyUsageSummary();
  for (const raw of usageSummaryRes.results) {
    accumulateUsageSummary(usageSummary, UsageAggregateDeltaSchema.parse(raw));
  }
  const usageEvents = usageEventsRes.results.map((raw) => mapAgentUsageEventRow(raw));

  const snapshot = createSnapshotFromWorkItem({
    workItemId: workItem.id,
    projectId: workItem.projectId,
    itemKey: workItem.itemKey,
    type: workItem.type,
    status: workItem.status,
    budget: workItem.budget,
    attemptsUsed: workItem.attemptsUsed,
    fixRoundsUsed: workItem.fixRoundsUsed,
    turnsUsed: workItem.turnsUsed,
    costUsdUsed: workItem.costUsdUsed,
    activeLeaseActorId: workItem.activeLeaseActorId,
    activeFencingToken: workItem.activeFencingToken,
    leaseExpiresAt: workItem.leaseExpiresAt,
    activeReviewLeases: toActiveReviewLeaseContext(workItem.reviewLeases),
    nowMs,
    externalWait: workItem.externalWait,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
  });
  const allowedActions = getWorkItemCapabilities(snapshot, {
    unfinishedBlockersCount: blockers.filter((b) => b.status !== "done").length,
    pendingGatesCount: approvalGates.filter((g) => g.status === "pending").length,
    nowMs,
    specComplete: isSpecComplete(workItem),
  }).actions;

  const seenArtifacts = new Set<string>();
  const artifactUris: Array<{ r2Key: string; uri: string }> = [];
  for (const cp of checkpoints) {
    if (cp.artifactR2Key && !seenArtifacts.has(cp.artifactR2Key)) {
      seenArtifacts.add(cp.artifactR2Key);
      artifactUris.push(toArtifactUri(cp.artifactR2Key));
    }
  }
  for (const pr of pullRequests) {
    if (pr.verificationR2Key && !seenArtifacts.has(pr.verificationR2Key)) {
      seenArtifacts.add(pr.verificationR2Key);
      artifactUris.push(toArtifactUri(pr.verificationR2Key));
    }
  }
  if (verificationListing) {
    for (const obj of verificationListing.objects) {
      if (!seenArtifacts.has(obj.key)) {
        seenArtifacts.add(obj.key);
        artifactUris.push(toArtifactUri(obj.key));
      }
    }
  }

  return {
    workItem,
    permalink: buildWorkItemPermalink(mediaUrlEnv ?? {}, workItem.itemKey),
    project,
    parent,
    children,
    targetRepo,
    checkpoints,
    blockers,
    blockedItems,
    pullRequests,
    reviewFindings,
    reviewVerdicts,
    media,
    approvalGates,
    usageSummary,
    usageEvents,
    allowedActions,
    mergeEligibility: mergeEligibilityResult.eligibility,
    events,
    trajectoryEvents,
    roleMessages,
    artifactUris,
  };
}

export async function getApprovalInbox(
  db: D1Database,
  projectId: string
): Promise<{
  projectId: string;
  trustBoundaryGlobs: string[];
  pendingGates: Array<
    ApprovalGateRecord & {
      itemKey: string;
      workItemTitle: string;
      workItemPriority?: number;
      workItemUpdatedAt?: string;
    }
  >;
  quarantinedItems: WorkItemRecord[];
  awaitingSpecApprovalItems: WorkItemRecord[];
  verdictsByWorkItemId: Record<string, ReviewVerdictSummary[]>;
}> {
  const project = await getProjectById(db, projectId);

  const GateWithItemSchema = ApprovalGateRowSchema.extend({
    item_key: z.string(),
    work_item_title: z.string(),
    work_item_priority: z.number().int(),
    work_item_updated_at: z.string(),
  });

  const [gatesRes, quarantinedRes, specApprovalRes] = await Promise.all([
    db
      .prepare(
        `SELECT g.*, w.item_key, w.title AS work_item_title,
                w.priority AS work_item_priority, w.updated_at AS work_item_updated_at
         FROM approval_gates g
         JOIN work_items w ON w.id = g.work_item_id
         WHERE w.project_id = ? AND g.status = 'pending'
         ORDER BY g.created_at ASC`
      )
      .bind(projectId)
      .all(),
    db
      .prepare(
        "SELECT * FROM work_items WHERE project_id = ? AND status = 'quarantined' ORDER BY updated_at DESC"
      )
      .bind(projectId)
      .all(),
    db
      .prepare(
        "SELECT * FROM work_items WHERE project_id = ? AND status = 'awaiting_spec_approval' ORDER BY updated_at DESC"
      )
      .bind(projectId)
      .all(),
  ]);

  const pendingGates = gatesRes.results.map((raw) => {
    const row = GateWithItemSchema.parse(raw);
    return {
      ...mapApprovalGateRow(row),
      itemKey: row.item_key,
      workItemTitle: row.work_item_title,
      workItemPriority: row.work_item_priority,
      workItemUpdatedAt: row.work_item_updated_at,
    };
  });

  const quarantinedItems = await attachActiveReviewLeases(
    db,
    quarantinedRes.results.map((raw) => mapWorkItemRow(raw))
  );
  const awaitingSpecApprovalItems = await attachActiveReviewLeases(
    db,
    specApprovalRes.results.map((raw) => mapWorkItemRow(raw))
  );
  const inboxItemIds = Array.from(
    new Set([
      ...pendingGates.map((gate) => gate.workItemId),
      ...quarantinedItems.map((item) => item.id),
      ...awaitingSpecApprovalItems.map((item) => item.id),
    ])
  );
  const verdictsByWorkItemId = await getLatestVerdictsByProject(
    db,
    projectId,
    inboxItemIds
  );

  return {
    projectId,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    pendingGates,
    quarantinedItems,
    awaitingSpecApprovalItems,
    verdictsByWorkItemId,
  };
}

const CountSchema = z.object({
  cnt: z.number(),
});

const CheckpointAggRowSchema = z.object({
  actor_id: z.string(),
  checkpoints_count: z.number(),
});

const LegacyCheckpointAggRowSchema = z.object({
  actor_id: z.string(),
  turns_used: z.number(),
  cost_usd_used: z.number(),
});

const UsageAggregateDeltaSchema = z.object({
  cost_source: CostSourceSchema,
  run_count: z.number(),
  turns_used: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cached_tokens: z.number(),
  cost_usd_used: z.number(),
});

const WorkItemUsageAggRowSchema = UsageAggregateDeltaSchema.extend({
  work_item_id: z.string(),
});

const UsageAggRowSchema = WorkItemUsageAggRowSchema.extend({
  role: ActorRoleSchema,
});

const ModelUsageAggRowSchema = UsageAggregateDeltaSchema.extend({
  runtime: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
});

const WorkItemModelUsageAggRowSchema = z.object({
  work_item_id: z.string(),
  runtime: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  run_count: z.number(),
});

const ActorCountAggRowSchema = z.object({
  actor_id: z.string(),
  cnt: z.number(),
});

function createEmptyCostSources(): CostSourceBreakdown {
  return { reported: 0, estimated: 0, unpriced: 0 };
}

function roundMicroUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function createEmptyUsageSummary(): UsageSummary {
  return {
    runCount: 0,
    turnsUsed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsdUsed: 0,
    unpricedRunCount: 0,
    costSources: createEmptyCostSources(),
  };
}

function accumulateUsageSummary(
  target: UsageSummary,
  row: {
    cost_source: CostSource;
    run_count: number;
    turns_used: number;
    input_tokens: number;
    output_tokens: number;
    cached_tokens: number;
    cost_usd_used: number;
  }
): void {
  const unpricedDelta = row.cost_source === "unpriced" ? row.run_count : 0;
  target.runCount += row.run_count;
  target.turnsUsed += row.turns_used;
  target.inputTokens += row.input_tokens;
  target.outputTokens += row.output_tokens;
  target.cachedTokens += row.cached_tokens;
  target.costUsdUsed = roundMicroUsd(target.costUsdUsed + row.cost_usd_used);
  target.unpricedRunCount += unpricedDelta;
  target.costSources[row.cost_source] += row.run_count;
}

function mapAgentUsageEventRow(raw: unknown): AgentUsageEventRecord {
  const row = AgentUsageEventRowSchema.parse(raw);
  return {
    id: row.id,
    workItemId: row.work_item_id,
    runId: row.run_id,
    actorId: row.actor_id,
    role: row.role,
    runtime: row.runtime,
    model: row.model,
    effort: row.effort,
    reviewFocus: row.review_focus,
    turnsDelta: row.turns_delta,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedTokens: row.cached_tokens,
    costUsdDelta: row.cost_usd_delta,
    costSource: row.cost_source,
    source: row.source,
    createdAt: row.created_at,
  };
}

function compareModelUsageIdentity(
  a: { runtime: string; model: string | null; effort: string | null },
  b: { runtime: string; model: string | null; effort: string | null }
): number {
  const rt = a.runtime.localeCompare(b.runtime);
  if (rt !== 0) {
    return rt;
  }
  const md = (a.model ?? "").localeCompare(b.model ?? "");
  if (md !== 0) {
    return md;
  }
  return (a.effort ?? "").localeCompare(b.effort ?? "");
}

const TELEMETRY_ROLES: readonly ActorRole[] = [
  "builder_agent",
  "reviewer_agent",
  "triage_agent",
  "human",
];

export async function getProjectTelemetry(
  db: D1Database,
  projectId: string
): Promise<ProjectTelemetry> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const [rawItems, activeReviewLeases] = await Promise.all([
    listWorkItems(db, projectId),
    listActiveReviewLeasesForProject(db, projectId, nowMs),
  ]);
  const items = attachReviewLeasesFromList(rawItems, activeReviewLeases);

  const countsByStatus = createEmptyStatusCounts();

  let activeLeases = activeReviewLeases.length;
  let attemptsUsed = 0;
  let fixRoundsUsed = 0;
  let turnsUsed = 0;
  let costUsdUsed = 0;

  for (const status of ALL_STATUSES) {
    countsByStatus[status] = 0;
  }

  for (const item of items) {
    countsByStatus[item.status] += 1;
    attemptsUsed += item.attemptsUsed;
    fixRoundsUsed += item.fixRoundsUsed;
    turnsUsed += item.turnsUsed;
    costUsdUsed += item.costUsdUsed;
    if (item.activeLeaseActorId && item.leaseExpiresAt && item.leaseExpiresAt > nowIso) {
      activeLeases += 1;
    }
  }

  const [
    pendingRes,
    prsRes,
    actorsList,
    cpAggRes,
    legacyCpAggRes,
    usageAggRes,
    modelAggRes,
    workItemModelAggRes,
    findingsAggRes,
    gatesAggRes,
  ] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM approval_gates g
         JOIN work_items w ON w.id = g.work_item_id
         WHERE w.project_id = ? AND g.status = 'pending'`
      )
      .bind(projectId)
      .first(),
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM pull_request_links p
         JOIN work_items w ON w.id = p.work_item_id
         WHERE w.project_id = ? AND p.pr_state = 'open'`
      )
      .bind(projectId)
      .first(),
    listActors(db),
    db
      .prepare(
        `SELECT c.actor_id,
                COUNT(*) AS checkpoints_count
         FROM agent_checkpoints c
         JOIN work_items w ON w.id = c.work_item_id
         WHERE w.project_id = ?
         GROUP BY c.actor_id`
      )
      .bind(projectId)
      .all(),
    db
      .prepare(
        `SELECT c.actor_id,
                COALESCE(SUM(c.turns_used_delta), 0) AS turns_used,
                COALESCE(SUM(c.cost_usd_delta), 0.0) AS cost_usd_used
         FROM agent_checkpoints c
         JOIN work_items w ON w.id = c.work_item_id
         WHERE w.project_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM agent_usage_events e
             WHERE e.work_item_id = c.work_item_id
               AND e.run_id = 'checkpoint:' || c.id
           )
         GROUP BY c.actor_id`
      )
      .bind(projectId)
      .all(),
    db
      .prepare(
        `SELECT work_item_id,
                role,
                cost_source,
                COUNT(*) AS run_count,
                COALESCE(SUM(turns_delta), 0) AS turns_used,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                COALESCE(SUM(cost_usd_delta), 0.0) AS cost_usd_used
         FROM agent_usage_events
         WHERE project_id = ?
         GROUP BY work_item_id, role, cost_source`
      )
      .bind(projectId)
      .all(),
    db
      .prepare(
        `SELECT runtime,
                model,
                effort,
                cost_source,
                COUNT(*) AS run_count,
                COALESCE(SUM(turns_delta), 0) AS turns_used,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                COALESCE(SUM(cost_usd_delta), 0.0) AS cost_usd_used
         FROM agent_usage_events
         WHERE project_id = ?
         GROUP BY runtime, model, effort, cost_source`
      )
      .bind(projectId)
      .all(),
    db
      .prepare(
        `SELECT work_item_id,
                runtime,
                model,
                effort,
                COUNT(*) AS run_count
         FROM agent_usage_events
         WHERE project_id = ?
         GROUP BY work_item_id, runtime, model, effort`
      )
      .bind(projectId)
      .all(),
    db
      .prepare(
        `SELECT f.actor_id, COUNT(*) AS cnt
         FROM review_findings f
         JOIN work_items w ON w.id = f.work_item_id
         WHERE w.project_id = ?
         GROUP BY f.actor_id`
      )
      .bind(projectId)
      .all(),
    db
      .prepare(
        `SELECT g.decided_by AS actor_id, COUNT(*) AS cnt
         FROM approval_gates g
         JOIN work_items w ON w.id = g.work_item_id
         WHERE w.project_id = ? AND g.decided_by IS NOT NULL
         GROUP BY g.decided_by`
      )
      .bind(projectId)
      .all(),
  ]);

  const pendingApprovals = pendingRes ? CountSchema.parse(pendingRes).cnt : 0;
  const openPullRequests = prsRes ? CountSchema.parse(prsRes).cnt : 0;

  const roleByActorId = new Map<string, ActorRole>();
  const breakdownMap = new Map<ActorRole, ActorRoleTelemetry>();
  for (const role of TELEMETRY_ROLES) {
    breakdownMap.set(role, {
      role,
      actorCount: 0,
      activeLeases: 0,
      checkpointsCount: 0,
      turnsUsed: 0,
      costUsdUsed: 0,
      reviewFindingsCount: 0,
      approvalsDecidedCount: 0,
      runCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      unpricedRunCount: 0,
      costSources: createEmptyCostSources(),
    });
  }

  for (const actor of actorsList) {
    roleByActorId.set(actor.id, actor.role);
    const entry = breakdownMap.get(actor.role);
    if (entry) {
      entry.actorCount += 1;
    }
  }

  const getRoleForActor = (actorId: string): ActorRole => {
    const known = roleByActorId.get(actorId);
    if (known) {
      return known;
    }
    if (actorId === "dev-human" || actorId.includes("human")) {
      return "human";
    }
    if (actorId.includes("review") || isExternalVcsActorId(actorId)) {
      return "reviewer_agent";
    }
    if (actorId.includes("triage")) {
      return "triage_agent";
    }
    return "builder_agent";
  };

  for (const item of items) {
    if (item.activeLeaseActorId && item.leaseExpiresAt && item.leaseExpiresAt > nowIso) {
      const entry = breakdownMap.get(getRoleForActor(item.activeLeaseActorId));
      if (entry) {
        entry.activeLeases += 1;
      }
    }
  }

  for (const lease of activeReviewLeases) {
    const entry = breakdownMap.get(getRoleForActor(lease.actorId));
    if (entry) {
      entry.activeLeases += 1;
    }
  }

  for (const raw of cpAggRes.results) {
    const row = CheckpointAggRowSchema.parse(raw);
    const entry = breakdownMap.get(getRoleForActor(row.actor_id));
    if (entry) {
      entry.checkpointsCount += row.checkpoints_count;
    }
  }

  for (const raw of legacyCpAggRes.results) {
    const row = LegacyCheckpointAggRowSchema.parse(raw);
    const entry = breakdownMap.get(getRoleForActor(row.actor_id));
    if (entry) {
      entry.turnsUsed += row.turns_used;
      entry.costUsdUsed = roundMicroUsd(entry.costUsdUsed + row.cost_usd_used);
    }
  }

  let totalRunCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalUnpricedRunCount = 0;
  const totalCostSources = createEmptyCostSources();
  const usageByWorkItemId: Record<string, UsageSummary> = {};

  for (const raw of usageAggRes.results) {
    const row = UsageAggRowSchema.parse(raw);
    const unpricedDelta = row.cost_source === "unpriced" ? row.run_count : 0;

    totalRunCount += row.run_count;
    totalInputTokens += row.input_tokens;
    totalOutputTokens += row.output_tokens;
    totalCachedTokens += row.cached_tokens;
    totalUnpricedRunCount += unpricedDelta;
    totalCostSources[row.cost_source] += row.run_count;

    const entry = breakdownMap.get(row.role);
    if (entry) {
      entry.runCount += row.run_count;
      entry.turnsUsed += row.turns_used;
      entry.inputTokens += row.input_tokens;
      entry.outputTokens += row.output_tokens;
      entry.cachedTokens += row.cached_tokens;
      entry.costUsdUsed = roundMicroUsd(entry.costUsdUsed + row.cost_usd_used);
      entry.unpricedRunCount += unpricedDelta;
      entry.costSources[row.cost_source] += row.run_count;
    }

    let itemUsage = usageByWorkItemId[row.work_item_id];
    if (!itemUsage) {
      itemUsage = createEmptyUsageSummary();
      usageByWorkItemId[row.work_item_id] = itemUsage;
    }
    accumulateUsageSummary(itemUsage, row);
  }

  const modelUsageMap = new Map<string, ModelUsageTelemetry>();
  for (const raw of modelAggRes.results) {
    const row = ModelUsageAggRowSchema.parse(raw);
    const key = JSON.stringify([row.runtime, row.model, row.effort]);
    let entry = modelUsageMap.get(key);
    if (!entry) {
      entry = {
        runtime: row.runtime,
        model: row.model,
        effort: row.effort,
        ...createEmptyUsageSummary(),
      };
      modelUsageMap.set(key, entry);
    }
    accumulateUsageSummary(entry, row);
  }
  const modelUsageBreakdown = Array.from(modelUsageMap.values()).sort((a, b) => {
    const totalA = a.inputTokens + a.outputTokens + a.cachedTokens;
    const totalB = b.inputTokens + b.outputTokens + b.cachedTokens;
    if (totalB !== totalA) {
      return totalB - totalA;
    }
    if (b.runCount !== a.runCount) {
      return b.runCount - a.runCount;
    }
    return compareModelUsageIdentity(a, b);
  });

  const modelsByWorkItemId: Record<string, WorkItemModelUsageTag[]> = {};
  for (const raw of workItemModelAggRes.results) {
    const row = WorkItemModelUsageAggRowSchema.parse(raw);
    let tags = modelsByWorkItemId[row.work_item_id];
    if (!tags) {
      tags = [];
      modelsByWorkItemId[row.work_item_id] = tags;
    }
    tags.push({
      runtime: row.runtime,
      model: row.model,
      effort: row.effort,
      runCount: row.run_count,
    });
  }
  for (const tags of Object.values(modelsByWorkItemId)) {
    tags.sort((a, b) => {
      if (b.runCount !== a.runCount) {
        return b.runCount - a.runCount;
      }
      return compareModelUsageIdentity(a, b);
    });
  }

  for (const raw of findingsAggRes.results) {
    const row = ActorCountAggRowSchema.parse(raw);
    const entry = breakdownMap.get(getRoleForActor(row.actor_id));
    if (entry) {
      entry.reviewFindingsCount += row.cnt;
    }
  }

  for (const raw of gatesAggRes.results) {
    const row = ActorCountAggRowSchema.parse(raw);
    const entry = breakdownMap.get(getRoleForActor(row.actor_id));
    if (entry) {
      entry.approvalsDecidedCount += row.cnt;
    }
  }

  const actorRoleBreakdown = TELEMETRY_ROLES.map((role) => {
    const entry = breakdownMap.get(role);
    if (!entry) {
      return {
        role,
        actorCount: 0,
        activeLeases: 0,
        checkpointsCount: 0,
        turnsUsed: 0,
        costUsdUsed: 0,
        reviewFindingsCount: 0,
        approvalsDecidedCount: 0,
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        unpricedRunCount: 0,
        costSources: createEmptyCostSources(),
      };
    }
    return entry;
  });

  return {
    projectId,
    totalWorkItems: items.length,
    countsByStatus,
    activeLeases,
    pendingApprovals,
    openPullRequests,
    totals: {
      attemptsUsed,
      fixRoundsUsed,
      turnsUsed,
      costUsdUsed: roundMicroUsd(costUsdUsed),
      runCount: totalRunCount,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cachedTokens: totalCachedTokens,
      unpricedRunCount: totalUnpricedRunCount,
      costSources: totalCostSources,
    },
    actorRoleBreakdown,
    modelUsageBreakdown,
    modelsByWorkItemId,
    usageByWorkItemId,
    items,
  };
}
