import { z } from "zod";
import { sha256Hex, generateApiToken } from "../auth/crypto";
import { computeDagMetrics, type DagEdge, type DagMetrics } from "../domain/dag";
import { fenceUntrustedGitHubText, truncateToTokenBudget } from "../domain/fencing";
import {
  ActorRowSchema,
  ApprovalGateRowSchema,
  CheckpointRowSchema,
  DEFAULT_WORK_ITEM_BUDGET,
  ProjectRepositoryRowSchema,
  ProjectRowSchema,
  PullRequestLinkRowSchema,
  ReviewFindingRowSchema,
  StringArraySchema,
  WorkItemBudgetSchema,
  WorkItemRowSchema,
} from "../domain/schemas";
import type {
  ActorRecord,
  ActorRole,
  AgentCheckpoint,
  ApprovalGateRecord,
  ProjectRecord,
  ProjectRepositoryRecord,
  PullRequestLinkRecord,
  ReviewFinding,
  WorkItemBudget,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemType,
} from "../domain/types";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";

const MAX_CONTEXT_CHARS = 10_000;

const ALL_STATUSES: readonly WorkItemStatus[] = [
  "backlog",
  "ready",
  "leased",
  "in_progress",
  "in_review",
  "changes_requested",
  "awaiting_human_approval",
  "blocked",
  "done",
  "quarantined",
  "canceled",
];

function parseJsonWithSchema<T>(raw: string, schema: z.ZodType<T>, label: string): T {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new DomainError("BAD_REQUEST", `Invalid JSON stored in ${label}`);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    throw new DomainError("BAD_REQUEST", `Invalid schema stored in ${label}`);
  }
  return parsed.data;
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
  return {
    id: row.id,
    projectId: row.project_id,
    githubOwner: row.github_owner,
    githubRepo: row.github_repo,
    defaultBranch: row.default_branch,
    installationId: row.installation_id,
    autoMergeEnabled: row.auto_merge_enabled === 1,
  };
}

export function mapWorkItemRow(rawRow: unknown): WorkItemRecord {
  const row = WorkItemRowSchema.parse(rawRow);
  return {
    id: row.id,
    projectId: row.project_id,
    itemKey: row.item_key,
    parentId: row.parent_id,
    type: row.type,
    title: row.title,
    specMarkdown: row.spec_markdown,
    acceptanceCriteria: parseJsonWithSchema(
      row.acceptance_criteria_json,
      StringArraySchema,
      "work_items.acceptance_criteria_json"
    ),
    status: row.status,
    priority: row.priority,
    targetRepoId: row.target_repo_id,
    labels: parseJsonWithSchema(row.labels_json, StringArraySchema, "work_items.labels_json"),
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
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapActorRow(rawRow: unknown): ActorRecord {
  const row = ActorRowSchema.parse(rawRow);
  return {
    id: row.id,
    displayName: row.display_name,
    role: row.role,
    scopes: parseJsonWithSchema(row.scopes_json, StringArraySchema, "actors.scopes_json"),
    isActive: row.is_active === 1,
    createdAt: row.created_at,
  };
}

function mapPullRequestRow(rawRow: unknown): PullRequestLinkRecord {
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

function mapApprovalGateRow(rawRow: unknown): ApprovalGateRecord {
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
    filePath: row.file_path,
    lineNumber: row.line_number,
    severity: row.severity,
    body: row.body,
    isResolved: row.is_resolved === 1,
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

export async function addProjectRepository(
  db: D1Database,
  projectId: string,
  input: {
    githubOwner: string;
    githubRepo: string;
    defaultBranch?: string;
    installationId: number;
    autoMergeEnabled?: boolean;
  }
): Promise<ProjectRepositoryRecord> {
  await getProjectById(db, projectId);
  const id = generateUlid();
  const defaultBranch = input.defaultBranch ?? "main";
  const autoMergeEnabled = input.autoMergeEnabled ?? false;

  try {
    await db
      .prepare(
        `INSERT INTO project_repositories (
          id, project_id, github_owner, github_repo, default_branch, installation_id, auto_merge_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        id,
        projectId,
        input.githubOwner,
        input.githubRepo,
        defaultBranch,
        input.installationId,
        autoMergeEnabled ? 1 : 0
      )
      .run();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new DomainError(
        "CONFLICT",
        `Repository '${input.githubOwner}/${input.githubRepo}' is already registered`
      );
    }
    throw error;
  }

  return {
    id,
    projectId,
    githubOwner: input.githubOwner,
    githubRepo: input.githubRepo,
    defaultBranch,
    installationId: input.installationId,
    autoMergeEnabled,
  };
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

export async function createActor(
  db: D1Database,
  input: {
    id?: string;
    displayName: string;
    role: ActorRole;
    scopes: string[];
  }
): Promise<{ actor: ActorRecord; token: string }> {
  const id = input.id ?? generateUlid();
  const rawToken = generateApiToken();
  const tokenHash = await sha256Hex(rawToken);
  const createdAt = new Date().toISOString();

  try {
    await db
      .prepare(
        `INSERT INTO actors (
          id, display_name, role, token_hash, scopes_json, is_active, created_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?)`
      )
      .bind(
        id,
        input.displayName,
        input.role,
        tokenHash,
        JSON.stringify(input.scopes),
        createdAt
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
      scopes: input.scopes,
      isActive: true,
      createdAt,
    },
    token: rawToken,
  };
}

export async function listActors(db: D1Database): Promise<ActorRecord[]> {
  const result = await db
    .prepare(
      "SELECT id, display_name, role, token_hash, scopes_json, is_active, created_at FROM actors ORDER BY created_at DESC"
    )
    .all();
  return result.results.map((row) => mapActorRow(row));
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

  const sql = `SELECT w.* FROM work_items w WHERE ${clauses.join(" AND ")} ORDER BY w.priority ASC, w.created_at ASC`;
  const result = await db.prepare(sql).bind(...params).all();
  const items = result.results.map((row) => mapWorkItemRow(row));

  const filtered = options.label
    ? items.filter((item) => item.labels.includes(options.label ?? ""))
    : items;

  return filtered.slice(0, effectiveLimit);
}

const DepSummaryRowSchema = z.object({
  id: z.string(),
  item_key: z.string(),
  title: z.string(),
  status: WorkItemRowSchema.shape.status,
});

export interface TaskContext {
  workItem: {
    id: string;
    projectId: string;
    itemKey: string;
    parentId: string | null;
    type: WorkItemType;
    title: string;
    status: WorkItemStatus;
    priority: number;
    labels: string[];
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
  specMarkdown: string;
  acceptanceCriteria: string[];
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
  unresolvedFindings: Array<{
    id: string;
    actorId: string;
    verdict: ReviewFinding["verdict"];
    filePath: string | null;
    lineNumber: number | null;
    severity: ReviewFinding["severity"];
    body: string;
    createdAt: string;
  }>;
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
  workItemId: string,
  artifactsBucket?: R2Bucket
): Promise<TaskContext> {
  const item = await getWorkItemById(db, workItemId);

  const [checkpointsRes, blockersRes, blockedRes, prsRes, findingsRes, verificationListing] =
    await Promise.all([
      db
        .prepare(
          "SELECT * FROM agent_checkpoints WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 3"
        )
        .bind(workItemId)
        .all(),
    db
      .prepare(
        `SELECT w.id, w.item_key, w.title, w.status
         FROM work_item_dependencies d
         JOIN work_items w ON w.id = d.blocker_id
         WHERE d.blocked_id = ?
         ORDER BY w.priority ASC, w.created_at ASC`
      )
      .bind(workItemId)
      .all(),
    db
      .prepare(
        `SELECT w.id, w.item_key, w.title, w.status
         FROM work_item_dependencies d
         JOIN work_items w ON w.id = d.blocked_id
         WHERE d.blocker_id = ?
         ORDER BY w.priority ASC, w.created_at ASC`
      )
      .bind(workItemId)
      .all(),
    db
      .prepare(
        "SELECT * FROM pull_request_links WHERE work_item_id = ? ORDER BY last_synced_at DESC"
      )
      .bind(workItemId)
      .all(),
    db
      .prepare(
        "SELECT * FROM review_findings WHERE work_item_id = ? AND is_resolved = 0 ORDER BY created_at DESC LIMIT 15"
      )
      .bind(workItemId)
      .all(),
    artifactsBucket
      ? artifactsBucket.list({
          prefix: `artifacts/${workItemId}/verification-`,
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

  const blockers = blockersRes.results.map((raw) => {
    const row = DepSummaryRowSchema.parse(raw);
    return {
      id: row.id,
      itemKey: row.item_key,
      title: row.title,
      status: row.status,
    };
  });

  const blockedItems = blockedRes.results.map((raw) => {
    const row = DepSummaryRowSchema.parse(raw);
    return {
      id: row.id,
      itemKey: row.item_key,
      title: row.title,
      status: row.status,
    };
  });

  const pullRequests = prsRes.results.map((raw) => mapPullRequestRow(raw));

  const unresolvedFindings: TaskContext["unresolvedFindings"] = [];
  const fencedComments: string[] = [];

  for (const raw of findingsRes.results) {
    const row = ReviewFindingRowSchema.parse(raw);
    const boundedBody = truncateToTokenBudget(row.body, 500);
    const isGitHubComment =
      row.actor_id === "github" || row.actor_id.startsWith("github:");
    if (isGitHubComment) {
      fencedComments.push(fenceUntrustedGitHubText(boundedBody));
    }
    unresolvedFindings.push({
      id: row.id,
      actorId: row.actor_id,
      verdict: row.verdict,
      filePath: row.file_path,
      lineNumber: row.line_number,
      severity: row.severity,
      body: isGitHubComment ? fenceUntrustedGitHubText(boundedBody) : boundedBody,
      createdAt: row.created_at,
    });
  }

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
      parentId: item.parentId,
      type: item.type,
      title: item.title,
      status: item.status,
      priority: item.priority,
      labels: item.labels,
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
    specMarkdown,
    acceptanceCriteria: item.acceptanceCriteria,
    recentCheckpoints,
    blockers,
    blockedItems,
    pullRequests,
    unresolvedFindings,
    fencedComments,
    artifactUris,
    approxTokenCount: 0,
  };

  let serializedLength = JSON.stringify(context).length;
  if (serializedLength > MAX_CONTEXT_CHARS) {
    const excess = serializedLength - MAX_CONTEXT_CHARS;
    const targetSpecMax = Math.max(200, specMarkdown.length - excess);
    specMarkdown = truncateToTokenBudget(specMarkdown, targetSpecMax);
    context.specMarkdown = specMarkdown;
    serializedLength = JSON.stringify(context).length;
  }

  context.approxTokenCount = Math.ceil(serializedLength / 4);
  return context;
}

export async function getProjectBoard(
  db: D1Database,
  projectId: string
): Promise<{
  project: ProjectRecord;
  items: WorkItemRecord[];
  columns: Record<WorkItemStatus, WorkItemRecord[]>;
  countsByStatus: Record<WorkItemStatus, number>;
}> {
  const project = await getProjectById(db, projectId);
  const items = await listWorkItems(db, projectId);

  const columns: Record<WorkItemStatus, WorkItemRecord[]> = {
    backlog: [],
    ready: [],
    leased: [],
    in_progress: [],
    in_review: [],
    changes_requested: [],
    awaiting_human_approval: [],
    blocked: [],
    done: [],
    quarantined: [],
    canceled: [],
  };

  const countsByStatus: Record<WorkItemStatus, number> = {
    backlog: 0,
    ready: 0,
    leased: 0,
    in_progress: 0,
    in_review: 0,
    changes_requested: 0,
    awaiting_human_approval: 0,
    blocked: 0,
    done: 0,
    quarantined: 0,
    canceled: 0,
  };

  for (const item of items) {
    columns[item.status].push(item);
    countsByStatus[item.status] += 1;
  }

  return {
    project,
    items,
    columns,
    countsByStatus,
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

export interface WorkItemDetail {
  workItem: WorkItemRecord;
  project: ProjectRecord;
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
  approvalGates: ApprovalGateRecord[];
  artifactUris: Array<{
    r2Key: string;
    uri: string;
  }>;
}

export async function getWorkItemDetail(
  db: D1Database,
  workItemId: string,
  artifactsBucket?: R2Bucket
): Promise<WorkItemDetail> {
  const workItem = await getWorkItemById(db, workItemId);
  const [
    project,
    checkpointsRes,
    blockersRes,
    blockedRes,
    prsRes,
    findingsRes,
    gatesRes,
    verificationListing,
  ] = await Promise.all([
    getProjectById(db, workItem.projectId),
    db
      .prepare(
        "SELECT * FROM agent_checkpoints WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 50"
      )
      .bind(workItemId)
      .all(),
    db
      .prepare(
        `SELECT w.id, w.item_key, w.title, w.status
         FROM work_item_dependencies d
         JOIN work_items w ON w.id = d.blocker_id
         WHERE d.blocked_id = ?
         ORDER BY w.priority ASC, w.created_at ASC`
      )
      .bind(workItemId)
      .all(),
    db
      .prepare(
        `SELECT w.id, w.item_key, w.title, w.status
         FROM work_item_dependencies d
         JOIN work_items w ON w.id = d.blocked_id
         WHERE d.blocker_id = ?
         ORDER BY w.priority ASC, w.created_at ASC`
      )
      .bind(workItemId)
      .all(),
    db
      .prepare(
        "SELECT * FROM pull_request_links WHERE work_item_id = ? ORDER BY last_synced_at DESC"
      )
      .bind(workItemId)
      .all(),
    db
      .prepare(
        "SELECT * FROM review_findings WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 50"
      )
      .bind(workItemId)
      .all(),
    db
      .prepare(
        "SELECT * FROM approval_gates WHERE work_item_id = ? ORDER BY created_at DESC, id DESC LIMIT 20"
      )
      .bind(workItemId)
      .all(),
    artifactsBucket
      ? artifactsBucket.list({
          prefix: `artifacts/${workItemId}/verification-`,
          limit: 5,
        })
      : Promise.resolve(null),
  ]);

  const checkpoints = checkpointsRes.results.map((raw) => mapCheckpointRow(raw));
  const blockers = blockersRes.results.map((raw) => {
    const row = DepSummaryRowSchema.parse(raw);
    return {
      id: row.id,
      itemKey: row.item_key,
      title: row.title,
      status: row.status,
    };
  });
  const blockedItems = blockedRes.results.map((raw) => {
    const row = DepSummaryRowSchema.parse(raw);
    return {
      id: row.id,
      itemKey: row.item_key,
      title: row.title,
      status: row.status,
    };
  });
  const pullRequests = prsRes.results.map((raw) => mapPullRequestRow(raw));
  const reviewFindings = findingsRes.results.map((raw) => mapReviewFindingRow(raw));
  const approvalGates = gatesRes.results.map((raw) => mapApprovalGateRow(raw));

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
    project,
    checkpoints,
    blockers,
    blockedItems,
    pullRequests,
    reviewFindings,
    approvalGates,
    artifactUris,
  };
}

export async function getApprovalInbox(
  db: D1Database,
  projectId: string
): Promise<{
  projectId: string;
  trustBoundaryGlobs: string[];
  pendingGates: Array<ApprovalGateRecord & { itemKey: string; workItemTitle: string }>;
  quarantinedItems: WorkItemRecord[];
}> {
  const project = await getProjectById(db, projectId);

  const GateWithItemSchema = ApprovalGateRowSchema.extend({
    item_key: z.string(),
    work_item_title: z.string(),
  });

  const [gatesRes, quarantinedRes] = await Promise.all([
    db
      .prepare(
        `SELECT g.*, w.item_key, w.title AS work_item_title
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
  ]);

  const pendingGates = gatesRes.results.map((raw) => {
    const row = GateWithItemSchema.parse(raw);
    return {
      ...mapApprovalGateRow(row),
      itemKey: row.item_key,
      workItemTitle: row.work_item_title,
    };
  });

  const quarantinedItems = quarantinedRes.results.map((raw) => mapWorkItemRow(raw));

  return {
    projectId,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    pendingGates,
    quarantinedItems,
  };
}

const CountSchema = z.object({
  cnt: z.number(),
});

const CheckpointAggRowSchema = z.object({
  actor_id: z.string(),
  checkpoints_count: z.number(),
  turns_used: z.number(),
  cost_usd_used: z.number(),
});

const ActorCountAggRowSchema = z.object({
  actor_id: z.string(),
  cnt: z.number(),
});

export interface ActorRoleTelemetry {
  role: ActorRole;
  actorCount: number;
  activeLeases: number;
  checkpointsCount: number;
  turnsUsed: number;
  costUsdUsed: number;
  reviewFindingsCount: number;
  approvalsDecidedCount: number;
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
): Promise<{
  projectId: string;
  totalWorkItems: number;
  countsByStatus: Record<WorkItemStatus, number>;
  activeLeases: number;
  pendingApprovals: number;
  openPullRequests: number;
  totals: {
    attemptsUsed: number;
    fixRoundsUsed: number;
    turnsUsed: number;
    costUsdUsed: number;
  };
  actorRoleBreakdown: ActorRoleTelemetry[];
  items: WorkItemRecord[];
}> {
  const items = await listWorkItems(db, projectId);
  const nowIso = new Date().toISOString();

  const countsByStatus: Record<WorkItemStatus, number> = {
    backlog: 0,
    ready: 0,
    leased: 0,
    in_progress: 0,
    in_review: 0,
    changes_requested: 0,
    awaiting_human_approval: 0,
    blocked: 0,
    done: 0,
    quarantined: 0,
    canceled: 0,
  };

  let activeLeases = 0;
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

  const [pendingRes, prsRes, actorsList, cpAggRes, findingsAggRes, gatesAggRes] =
    await Promise.all([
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
                  COUNT(*) AS checkpoints_count,
                  COALESCE(SUM(c.turns_used_delta), 0) AS turns_used,
                  COALESCE(SUM(c.cost_usd_delta), 0.0) AS cost_usd_used
           FROM agent_checkpoints c
           JOIN work_items w ON w.id = c.work_item_id
           WHERE w.project_id = ?
           GROUP BY c.actor_id`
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
    if (actorId.includes("review") || actorId.startsWith("github:")) {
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

  for (const raw of cpAggRes.results) {
    const row = CheckpointAggRowSchema.parse(raw);
    const entry = breakdownMap.get(getRoleForActor(row.actor_id));
    if (entry) {
      entry.checkpointsCount += row.checkpoints_count;
      entry.turnsUsed += row.turns_used;
      entry.costUsdUsed = Math.round((entry.costUsdUsed + row.cost_usd_used) * 1_000_000) / 1_000_000;
    }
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
      costUsdUsed: Math.round(costUsdUsed * 1_000_000) / 1_000_000,
    },
    actorRoleBreakdown,
    items,
  };
}
