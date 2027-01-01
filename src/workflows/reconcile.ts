import { z } from "zod";
import { sha256Hex } from "../auth/crypto";
import type { RecordProjectEventInput } from "../do/types";
import {
  formatGitHubChecksLine,
  formatGitHubIssueCommentLine,
  formatGitHubPrClosedLine,
  formatGitHubPrMergedLine,
  formatGitHubPrReviewLine,
  formatGitHubPrSyncedLine,
} from "../domain/event-lines";
import { fenceUntrustedGitHubText } from "../domain/fencing";
import {
  ActiveVcsProviderIdSchema,
  PullRequestLinkRowSchema,
  type ReconcileStalePrsItem,
  ReconcileStalePrsInputSchema,
  type ReconcileStalePrsResult,
} from "../domain/schemas";
import type {
  ProjectRepositoryRecord,
  VcsQueueMessage,
  WorkItemRecord,
  WorkItemStatus,
} from "../domain/types";
import { generateUlid } from "../domain/ulid";
import { logInfo, logWarn } from "../lib/logger";
import { getWorkItemById, mapRepositoryRow, mapWorkItemRow } from "../services/work-items";
import { isTrackingCommentBody } from "../vcs/comments";
import { extractWorkItemKey } from "../vcs/parser";
import { createVcsClient, getVcsProviderAdapter } from "../vcs/registry";
import { getResolvedProjectVcsConfig } from "../vcs/settings";
import type {
  ActiveVcsProviderId,
  ResolvedProjectVcsConfig,
  VcsClient,
} from "../vcs/types";

const CountRowSchema = z.object({
  cnt: z.number(),
});

const StaleOpenPrLinkRowSchema = PullRequestLinkRowSchema.extend({
  repo_project_id: z.string(),
  repo_provider: z.string().nullable().optional(),
  repo_owner: z.string(),
  repo_name: z.string(),
  repo_default_branch: z.string(),
  repo_installation_id: z.number(),
  repo_auto_merge_enabled: z.number(),
  item_key: z.string().nullish(),
});

function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const redacted = collapsed
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/PRIVATE-TOKEN:\s*\S+/gi, "PRIVATE-TOKEN: [REDACTED]")
    .replace(/\btoken\s+\S+/gi, "token [REDACTED]");
  return redacted.length > 240 ? `${redacted.slice(0, 237)}...` : redacted;
}

async function claimReconcileEffect(
  db: D1Database,
  input: {
    projectId: string;
    provider: string;
    effectKey: string;
    nowIso: string;
  }
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO vcs_reconcile_effects (
        project_id, provider, effect_key, created_at
      ) VALUES (?, ?, ?, ?)`
    )
    .bind(input.projectId, input.provider, input.effectKey, input.nowIso)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

async function releaseReconcileEffect(
  db: D1Database,
  input: { projectId: string; provider: string; effectKey: string }
): Promise<void> {
  await db
    .prepare(
      "DELETE FROM vcs_reconcile_effects WHERE project_id = ? AND provider = ? AND effect_key = ?"
    )
    .bind(input.projectId, input.provider, input.effectKey)
    .run();
}

async function recordReconcileEventOnce(params: {
  env: Env;
  projectId: string;
  provider: ActiveVcsProviderId;
  effectKey: string;
  nowIso: string;
  stub: { recordProjectEvent: (input: RecordProjectEventInput) => Promise<unknown> };
  event: RecordProjectEventInput;
}): Promise<boolean> {
  const effect = {
    projectId: params.projectId,
    provider: params.provider,
    effectKey: params.effectKey,
  };
  const claimed = await claimReconcileEffect(params.env.DB, {
    ...effect,
    nowIso: params.nowIso,
  });
  if (!claimed) {
    logInfo("vcs_reconcile_effect_duplicate_skipped", {
      ...effect,
      workItemId: params.event.workItemId ?? null,
      eventType: params.event.eventType,
    });
    return false;
  }

  try {
    await params.stub.recordProjectEvent(params.event);
    return true;
  } catch (error) {
    await releaseReconcileEffect(params.env.DB, effect);
    throw error;
  }
}

export type ReconcileStaleOpenPrLinksOptions = {
  projectId?: string;
  minAgeSeconds?: number;
  limit?: number;
  dryRun?: boolean;
  now?: Date;
  fetchImpl?: typeof fetch;
  vcsClient?: VcsClient;
};

const SUPPORTED_PR_ACTIONS = new Set([
  "opened",
  "synchronize",
  "reopened",
  "closed",
  "converted_to_draft",
  "ready_for_review",
]);

export type ReconcileOptions = {
  fetchImpl?: typeof fetch;
  vcsClient?: VcsClient;
};

export type ReconcileResult = {
  handled: boolean;
  reason?: string;
  workItemId?: string;
  prNumber?: number;
  status?: WorkItemStatus;
  autoMergeEnabled?: boolean;
  merged?: boolean;
};

type PullRequestLinkRow = z.infer<typeof PullRequestLinkRowSchema>;

function getProviderDisplayName(provider: ActiveVcsProviderId): string {
  return getVcsProviderAdapter(provider)?.metadata.displayName ?? provider;
}

async function findRepository(
  db: D1Database,
  opts: {
    projectId: string;
    provider: ActiveVcsProviderId;
    owner: string;
    repo: string;
  }
): Promise<ProjectRepositoryRecord | null> {
  const raw = await db
    .prepare(
      "SELECT * FROM project_repositories WHERE project_id = ? AND provider = ? AND LOWER(github_owner) = LOWER(?) AND LOWER(github_repo) = LOWER(?) LIMIT 1"
    )
    .bind(opts.projectId, opts.provider, opts.owner, opts.repo)
    .first();
  if (!raw) {
    return null;
  }
  return mapRepositoryRow(raw);
}

async function findPrLinkByNumber(
  db: D1Database,
  repoId: string,
  prNumber: number
): Promise<PullRequestLinkRow | null> {
  const raw = await db
    .prepare("SELECT * FROM pull_request_links WHERE repo_id = ? AND pr_number = ? LIMIT 1")
    .bind(repoId, prNumber)
    .first();
  return raw ? PullRequestLinkRowSchema.parse(raw) : null;
}

async function findPrLinksForCheck(
  db: D1Database,
  repoId: string,
  headSha: string,
  prNumbers?: number[]
): Promise<PullRequestLinkRow[]> {
  const byId = new Map<string, PullRequestLinkRow>();

  if (prNumbers && prNumbers.length > 0) {
    for (const prNumber of prNumbers) {
      const link = await findPrLinkByNumber(db, repoId, prNumber);
      if (link) {
        byId.set(link.id, link);
      }
    }
  }

  if (byId.size === 0) {
    const res = await db
      .prepare("SELECT * FROM pull_request_links WHERE repo_id = ? AND head_sha = ?")
      .bind(repoId, headSha)
      .all();
    for (const raw of res.results) {
      const parsed = PullRequestLinkRowSchema.parse(raw);
      byId.set(parsed.id, parsed);
    }
  }

  return [...byId.values()];
}

async function findWorkItemByKey(
  db: D1Database,
  projectId: string,
  itemKey: string
): Promise<WorkItemRecord | null> {
  const raw = await db
    .prepare("SELECT * FROM work_items WHERE project_id = ? AND UPPER(item_key) = UPPER(?) LIMIT 1")
    .bind(projectId, itemKey)
    .first();
  return raw ? mapWorkItemRow(raw) : null;
}

async function countPendingApprovalGates(db: D1Database, workItemId: string): Promise<number> {
  const raw = await db
    .prepare("SELECT COUNT(*) AS cnt FROM approval_gates WHERE work_item_id = ? AND status = 'pending'")
    .bind(workItemId)
    .first();
  return raw ? CountRowSchema.parse(raw).cnt : 0;
}

function mapCheckConclusion(conclusion: string | null): "success" | "failure" | "pending" {
  switch (conclusion) {
    case "success":
      return "success";
    case "failure":
    case "timed_out":
    case "cancelled":
    case "action_required":
      return "failure";
    default:
      return "pending";
  }
}

function ensureSameProject(
  repo: ProjectRepositoryRecord,
  workItem: WorkItemRecord
): ReconcileResult | null {
  if (workItem.projectId === repo.projectId) {
    return null;
  }
  logWarn("vcs_reconcile_cross_project_mismatch", {
    repoProjectId: repo.projectId,
    workItemProjectId: workItem.projectId,
    workItemId: workItem.id,
    repoId: repo.id,
  });
  return { handled: false, reason: "cross_project_mismatch" };
}

function createOptionalClient(params: {
  integration: ResolvedProjectVcsConfig;
  options?: ReconcileOptions;
  allowLocalHttp: boolean;
  installationId?: number;
}): VcsClient | null {
  if (!params.integration.enabled) {
    return null;
  }
  return createVcsClient({
    integration: params.integration,
    fetchImpl: params.options?.fetchImpl,
    allowLocalHttp: params.allowLocalHttp,
    installationId: params.installationId,
  });
}

async function maybeEnableAutoMerge(params: {
  env: Env;
  repo: ProjectRepositoryRecord;
  workItem: WorkItemRecord;
  prLink: PullRequestLinkRow;
  installationId: number;
  client: VcsClient | null;
}): Promise<boolean> {
  if (!params.repo.autoMergeEnabled) {
    return false;
  }
  if (!params.client) {
    return false;
  }
  if (params.prLink.pr_state !== "open" || params.prLink.ci_status !== "success") {
    return false;
  }
  if (params.workItem.status !== "in_review") {
    return false;
  }

  const pendingGates = await countPendingApprovalGates(params.env.DB, params.workItem.id);
  if (pendingGates > 0) {
    logWarn("vcs_auto_merge_skipped", {
      reason: "pending_approval_gates",
      message: "Auto-merge skipped because pending approval gates remain",
      projectId: params.repo.projectId,
      repoId: params.repo.id,
      workItemId: params.workItem.id,
      prNumber: params.prLink.pr_number,
      headSha: params.prLink.head_sha,
      pendingGates,
    });
    return false;
  }

  try {
    await params.client.enablePullRequestAutoMerge({
      owner: params.repo.owner,
      repo: params.repo.repo,
      prNumber: params.prLink.pr_number,
      installationId: params.installationId,
    });
  } catch (error) {
    logWarn("vcs_auto_merge_enable_failed", {
      projectId: params.repo.projectId,
      repoId: params.repo.id,
      workItemId: params.workItem.id,
      prNumber: params.prLink.pr_number,
      headSha: params.prLink.head_sha,
      error: sanitizeErrorMessage(error),
    });
    return false;
  }

  return true;
}

async function hasPassedReviewForSha(
  db: D1Database,
  workItemId: string,
  headSha: string
): Promise<boolean> {
  const passRow = await db
    .prepare(
      `SELECT 1 AS ok FROM review_verdicts
       WHERE work_item_id = ? AND reviewed_sha = ? AND is_advisory = 0 AND verdict = 'pass'
       LIMIT 1`
    )
    .bind(workItemId, headSha)
    .first();
  if (!passRow) {
    return false;
  }

  const blockRow = await db
    .prepare(
      `SELECT 1 AS blocked FROM review_verdicts
       WHERE work_item_id = ? AND reviewed_sha = ? AND is_advisory = 0 AND verdict = 'block'
       LIMIT 1`
    )
    .bind(workItemId, headSha)
    .first();
  if (blockRow) {
    return false;
  }

  const nowMs = Date.now();
  const activeLeaseRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM review_leases
       WHERE work_item_id = ? AND reviewed_sha = ? AND expires_at_ms > ?`
    )
    .bind(workItemId, headSha, nowMs)
    .first();
  const activeLeases = activeLeaseRow ? CountRowSchema.parse(activeLeaseRow).cnt : 0;
  return activeLeases === 0;
}

async function maybeBackendMergePullRequest(params: {
  env: Env;
  repo: ProjectRepositoryRecord;
  workItem: WorkItemRecord;
  prLink: PullRequestLinkRow;
  installationId: number;
  client: VcsClient | null;
}): Promise<{ merged: boolean; unlockedWorkItemIds: string[] }> {
  if (!params.repo.autoMergeEnabled) {
    if (
      params.workItem.status === "in_review" &&
      params.prLink.pr_state === "open" &&
      params.prLink.ci_status === "success"
    ) {
      logWarn("vcs_auto_merge_skipped", {
        reason: "auto_merge_disabled",
        message: "auto-merge skipped because repo flag disabled (autoMergeEnabled=false)",
        projectId: params.repo.projectId,
        repoId: params.repo.id,
        workItemId: params.workItem.id,
        prNumber: params.prLink.pr_number,
        headSha: params.prLink.head_sha,
        autoMergeEnabled: false,
      });
    }
    return { merged: false, unlockedWorkItemIds: [] };
  }
  if (!params.client) {
    return { merged: false, unlockedWorkItemIds: [] };
  }
  if (params.prLink.pr_state !== "open" || params.prLink.ci_status !== "success") {
    return { merged: false, unlockedWorkItemIds: [] };
  }
  if (params.workItem.status !== "in_review") {
    return { merged: false, unlockedWorkItemIds: [] };
  }

  const pendingGates = await countPendingApprovalGates(params.env.DB, params.workItem.id);
  if (pendingGates > 0) {
    return { merged: false, unlockedWorkItemIds: [] };
  }

  const passedReview = await hasPassedReviewForSha(
    params.env.DB,
    params.workItem.id,
    params.prLink.head_sha
  );
  if (!passedReview) {
    return { merged: false, unlockedWorkItemIds: [] };
  }

  const nowIso = new Date().toISOString();
  try {
    const mergeRes = await params.client.mergePullRequest({
      owner: params.repo.owner,
      repo: params.repo.repo,
      prNumber: params.prLink.pr_number,
      headSha: params.prLink.head_sha,
      installationId: params.installationId,
    });
    if (!mergeRes.merged) {
      return { merged: false, unlockedWorkItemIds: [] };
    }

    const stub = params.env.PROJECT_COORDINATOR.getByName(params.workItem.projectId);
    const markRes = await stub.markMergedAndUnlock({
      workItemId: params.workItem.id,
      prNumber: params.prLink.pr_number,
      mergedAt: nowIso,
    });

    await stub.recordProjectEvent({
      projectId: params.workItem.projectId,
      lane: params.workItem.lane,
      source: "pr",
      workItemId: params.workItem.id,
      eventType: "pr_event",
      eventLine: formatGitHubPrMergedLine(params.prLink.pr_number, params.prLink.head_sha),
      payload: {
        prNumber: params.prLink.pr_number,
        action: "merged",
        mergedByBackend: true,
        headSha: params.prLink.head_sha,
        mergeCommitSha: mergeRes.sha,
      },
      timestamp: nowIso,
    });

    logInfo("vcs_backend_pr_merged", {
      projectId: params.workItem.projectId,
      workItemId: params.workItem.id,
      prNumber: params.prLink.pr_number,
      headSha: params.prLink.head_sha,
      mergeCommitSha: mergeRes.sha,
    });

    return { merged: true, unlockedWorkItemIds: markRes.unlockedWorkItemIds };
  } catch (error) {
    logWarn("vcs_backend_merge_failed", {
      projectId: params.workItem.projectId,
      workItemId: params.workItem.id,
      prNumber: params.prLink.pr_number,
      headSha: params.prLink.head_sha,
      error: sanitizeErrorMessage(error),
    });
    return { merged: false, unlockedWorkItemIds: [] };
  }
}

/** Attempts a backend PR merge when the work item has passed review, has green CI, and has no pending gates. */
export async function maybeMergeWorkItemPullRequest(
  env: Env,
  workItemId: string,
  options?: ReconcileOptions
): Promise<{ merged: boolean; unlockedWorkItemIds: string[] }> {
  const workItem = await getWorkItemById(env.DB, workItemId);
  if (workItem.status !== "in_review") {
    return { merged: false, unlockedWorkItemIds: [] };
  }

  const rawLink = await env.DB.prepare(
    `SELECT
       l.*,
       r.project_id AS repo_project_id,
       r.provider AS repo_provider,
       r.github_owner AS repo_owner,
       r.github_repo AS repo_name,
       r.default_branch AS repo_default_branch,
       r.installation_id AS repo_installation_id,
       r.auto_merge_enabled AS repo_auto_merge_enabled,
       ? AS item_key
     FROM pull_request_links l
     INNER JOIN project_repositories r ON r.id = l.repo_id
     WHERE l.work_item_id = ? AND l.pr_state = 'open' AND l.ci_status = 'success' AND r.auto_merge_enabled = 1
     ORDER BY l.last_synced_at DESC
     LIMIT 1`
  )
    .bind(workItem.itemKey, workItemId)
    .first();

  if (!rawLink) {
    if (workItem.status === "in_review") {
      const disabledLink = await env.DB.prepare(
        `SELECT l.pr_number, l.head_sha, r.id AS repo_id
         FROM pull_request_links l
         INNER JOIN project_repositories r ON r.id = l.repo_id
         WHERE l.work_item_id = ?
           AND l.pr_state = 'open'
           AND l.ci_status = 'success'
           AND r.auto_merge_enabled = 0
         ORDER BY l.last_synced_at DESC
         LIMIT 1`
      )
        .bind(workItemId)
        .first();
      if (disabledLink) {
        const parsed = z
          .object({ pr_number: z.number(), head_sha: z.string(), repo_id: z.string() })
          .parse(disabledLink);
        logWarn("vcs_auto_merge_skipped", {
          reason: "auto_merge_disabled",
          message: "auto-merge skipped because repo flag disabled (autoMergeEnabled=false)",
          projectId: workItem.projectId,
          repoId: parsed.repo_id,
          workItemId: workItem.id,
          prNumber: parsed.pr_number,
          headSha: parsed.head_sha,
          autoMergeEnabled: false,
        });
      }
    }
    return { merged: false, unlockedWorkItemIds: [] };
  }

  const row = StaleOpenPrLinkRowSchema.parse(rawLink);
  const providerParse = ActiveVcsProviderIdSchema.safeParse(row.repo_provider ?? "github");
  if (!providerParse.success) {
    return { merged: false, unlockedWorkItemIds: [] };
  }

  const repo: ProjectRepositoryRecord = {
    id: row.repo_id,
    projectId: row.repo_project_id,
    provider: providerParse.data,
    owner: row.repo_owner,
    repo: row.repo_name,
    defaultBranch: row.repo_default_branch,
    installationId: row.repo_installation_id,
    autoMergeEnabled: row.repo_auto_merge_enabled === 1,
  };

  if (repo.projectId !== workItem.projectId) {
    return { merged: false, unlockedWorkItemIds: [] };
  }

  const integration = await getResolvedProjectVcsConfig(env, workItem.projectId);
  const installationId =
    repo.installationId > 0
      ? repo.installationId
      : integration.provider === "github"
        ? (integration.config.defaultInstallationId ?? 0)
        : 0;

  const client = options?.vcsClient
    ? options.vcsClient
    : createOptionalClient({
        integration,
        options,
        allowLocalHttp: env.DEV_BYPASS_AUTH === "true",
        installationId,
      });

  return maybeBackendMergePullRequest({
    env,
    repo,
    workItem,
    prLink: row,
    installationId,
    client,
  });
}

function buildTrackingCommentBody(params: {
  env: Env;
  workItem: WorkItemRecord;
  headSha: string;
  ciStatus: string;
  verificationR2Key: string | null;
}): string {
  const lines = [
    `### Agent PM Tracking: \`${params.workItem.itemKey}\``,
    `- **Title:** ${params.workItem.title}`,
    `- **Status:** \`${params.workItem.status}\``,
    `- **CI Status:** \`${params.ciStatus}\``,
    `- **Head SHA:** \`${params.headSha.slice(0, 12)}\``,
  ];

  if (params.verificationR2Key) {
    const normalizedKey = params.verificationR2Key.replace(/^artifacts\//, "");
    const artifactPath = `/api/v1/artifacts/${normalizedKey}`;
    const baseUrl = params.env.APP_BASE_URL?.trim().replace(/\/+$/, "");
    const verificationUrl = baseUrl ? `${baseUrl}${artifactPath}` : artifactPath;
    lines.push(`- **Verification Packet:** [View Verification Packet](${verificationUrl})`);
  }

  return lines.join("\n");
}

function isCompletedCheckEvent(message: { status: string; action?: string }): boolean {
  return message.status === "completed" && (!message.action || message.action === "completed");
}

async function upsertTrackingComment(params: {
  env: Env;
  client: VcsClient | null;
  owner: string;
  repo: string;
  installationId: number;
  workItem: WorkItemRecord;
  prNumber: number;
  headSha: string;
  ciStatus: string;
  verificationR2Key: string | null;
  deliveryId?: string;
}): Promise<void> {
  if (!params.client) {
    return;
  }

  const body = buildTrackingCommentBody({
    env: params.env,
    workItem: params.workItem,
    headSha: params.headSha,
    ciStatus: params.ciStatus,
    verificationR2Key: params.verificationR2Key,
  });
  try {
    await params.client.upsertPrComment({
      owner: params.owner,
      repo: params.repo,
      prNumber: params.prNumber,
      body,
      installationId: params.installationId,
    });
  } catch (error) {
    logWarn("vcs_tracking_comment_failed", {
      projectId: params.workItem.projectId,
      workItemId: params.workItem.id,
      prNumber: params.prNumber,
      headSha: params.headSha,
      deliveryId: params.deliveryId,
      error: sanitizeErrorMessage(error),
    });
  }
}

async function reconcilePullRequestEvent(
  env: Env,
  repo: ProjectRepositoryRecord,
  message: Extract<VcsQueueMessage, { kind: "pull_request_event" }>,
  installationId: number,
  client: VcsClient | null
): Promise<ReconcileResult> {
  if (!SUPPORTED_PR_ACTIONS.has(message.action)) {
    return {
      handled: false,
      reason: `ignored_pr_action:${message.action}`,
      prNumber: message.prNumber,
    };
  }

  const existingLink = await findPrLinkByNumber(env.DB, repo.id, message.prNumber);
  let workItem: WorkItemRecord | null = null;

  if (existingLink) {
    workItem = await getWorkItemById(env.DB, existingLink.work_item_id);
  } else {
    const itemKey = extractWorkItemKey(message.prBody, message.branchName);
    if (!itemKey) {
      return {
        handled: false,
        reason: "no_work_item_key",
        prNumber: message.prNumber,
      };
    }
    workItem = await findWorkItemByKey(env.DB, repo.projectId, itemKey);
    if (!workItem) {
      return {
        handled: false,
        reason: "work_item_not_found",
        prNumber: message.prNumber,
      };
    }
  }

  const mismatch = ensureSameProject(repo, workItem);
  if (mismatch) {
    return mismatch;
  }

  const nowIso = new Date().toISOString();
  const prState: "open" | "closed" | "merged" =
    message.action === "closed" && message.merged
      ? "merged"
      : message.action === "closed"
        ? "closed"
        : "open";

  if (existingLink?.pr_state === "merged" && (prState !== "merged" || workItem.status === "done")) {
    logInfo("vcs_reconcile_ignored_merged_pr_event", {
      projectId: repo.projectId,
      repoId: repo.id,
      prNumber: message.prNumber,
      workItemId: workItem.id,
      deliveryId: message.deliveryId,
      action: message.action,
      incomingHeadSha: message.headSha,
      mergedHeadSha: existingLink.head_sha,
    });
    return {
      handled: false,
      reason: "pr_already_merged",
      workItemId: workItem.id,
      prNumber: message.prNumber,
      status: workItem.status,
    };
  }

  const linkChanged =
    !existingLink ||
    existingLink.work_item_id !== workItem.id ||
    existingLink.head_sha !== message.headSha ||
    existingLink.pr_state !== prState;
  const stateTransitionKey = `${existingLink?.pr_state ?? "none"}:${existingLink?.head_sha ?? "none"}->${prState}:${message.headSha}`;
  const prEventEffectKey = `pr_sync:${repo.id}:${message.prNumber}:${stateTransitionKey}`;
  const prNotifyEffectKey = `pr_notify:${repo.id}:${message.prNumber}:${stateTransitionKey}`;

  const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
  const upsertPrLink = async () =>
    env.DB.prepare(
      `INSERT INTO pull_request_links (
        id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
        pr_state, ci_status, verification_r2_key, last_synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)
      ON CONFLICT(repo_id, pr_number) DO UPDATE SET
        work_item_id = excluded.work_item_id,
        pr_url = excluded.pr_url,
        branch_name = excluded.branch_name,
        head_sha = excluded.head_sha,
        pr_state = excluded.pr_state,
        ci_status = CASE
          WHEN pull_request_links.head_sha != excluded.head_sha THEN 'pending'
          ELSE pull_request_links.ci_status
        END,
        last_synced_at = excluded.last_synced_at
      WHERE pull_request_links.pr_state != 'merged'`
    )
      .bind(
        generateUlid(),
        workItem.id,
        repo.id,
        message.prNumber,
        message.prUrl,
        message.branchName,
        message.headSha,
        prState,
        nowIso
      )
      .run();

  const ensureUpsertNotMerged = (upsertResult: D1Result) => {
    if (upsertResult.meta?.changes === 0 && prState !== "merged") {
      logInfo("vcs_reconcile_ignored_merged_pr_event", {
        projectId: repo.projectId,
        repoId: repo.id,
        prNumber: message.prNumber,
        workItemId: workItem.id,
        deliveryId: message.deliveryId,
        action: message.action,
        incomingHeadSha: message.headSha,
        mergedHeadSha: existingLink?.head_sha ?? null,
      });
      return {
        handled: false,
        reason: "pr_already_merged",
        workItemId: workItem.id,
        prNumber: message.prNumber,
        status: workItem.status,
      } satisfies ReconcileResult;
    }
    return null;
  };

  if (message.action === "closed" && message.merged) {
    const upsertResult = await upsertPrLink();
    const mergedGuard = ensureUpsertNotMerged(upsertResult);
    if (mergedGuard) {
      return mergedGuard;
    }
    const mergedResult = await stub.markMergedAndUnlock({
      workItemId: workItem.id,
      prNumber: message.prNumber,
      mergedAt: message.mergedAt ?? nowIso,
    });
    await recordReconcileEventOnce({
      env,
      projectId: workItem.projectId,
      provider: message.provider,
      effectKey: `pr_merged:${repo.id}:${message.prNumber}:${message.headSha}`,
      nowIso: message.mergedAt ?? nowIso,
      stub,
      event: {
        projectId: workItem.projectId,
        lane: workItem.lane,
        source: "pr",
        workItemId: workItem.id,
        eventType: "pr_event",
        eventLine: formatGitHubPrMergedLine(message.prNumber, message.headSha),
        payload: {
          prNumber: message.prNumber,
          action: "merged",
          headSha: message.headSha,
        },
        timestamp: message.mergedAt ?? nowIso,
      },
    });
    return {
      handled: true,
      workItemId: workItem.id,
      prNumber: message.prNumber,
      status: mergedResult.status,
    };
  }

  if (message.action === "closed") {
    if (linkChanged) {
      await recordReconcileEventOnce({
        env,
        projectId: workItem.projectId,
        provider: message.provider,
        effectKey: prEventEffectKey,
        nowIso,
        stub,
        event: {
          projectId: workItem.projectId,
          lane: workItem.lane,
          source: "pr",
          workItemId: workItem.id,
          eventType: "pr_event",
          eventLine: formatGitHubPrClosedLine(message.prNumber),
          payload: {
            prNumber: message.prNumber,
            action: "closed",
            headSha: message.headSha,
          },
          timestamp: nowIso,
        },
      });
    }
    const upsertResult = await upsertPrLink();
    const mergedGuard = ensureUpsertNotMerged(upsertResult);
    if (mergedGuard) {
      return mergedGuard;
    }
    return {
      handled: true,
      workItemId: workItem.id,
      prNumber: message.prNumber,
      status: workItem.status,
    };
  }

  if (
    message.action === "opened" ||
    message.action === "reopened" ||
    message.action === "synchronize"
  ) {
    if (linkChanged) {
      await recordReconcileEventOnce({
        env,
        projectId: workItem.projectId,
        provider: message.provider,
        effectKey: prEventEffectKey,
        nowIso,
        stub,
        event: {
          projectId: workItem.projectId,
          lane: workItem.lane,
          source: "pr",
          workItemId: workItem.id,
          eventType: "pr_event",
          eventLine: formatGitHubPrSyncedLine(message.prNumber, message.action, message.headSha),
          payload: {
            prNumber: message.prNumber,
            action: message.action,
            headSha: message.headSha,
          },
          timestamp: nowIso,
        },
      });
    }

    const upsertResult = await upsertPrLink();
    const mergedGuard = ensureUpsertNotMerged(upsertResult);
    if (mergedGuard) {
      return mergedGuard;
    }

    if (linkChanged) {
      if (client) {
        const syncedLink = await findPrLinkByNumber(env.DB, repo.id, message.prNumber);
        await upsertTrackingComment({
          env,
          client,
          owner: message.owner,
          repo: message.repo,
          installationId,
          workItem,
          prNumber: message.prNumber,
          headSha: message.headSha,
          ciStatus: syncedLink?.ci_status ?? "pending",
          verificationR2Key: syncedLink?.verification_r2_key ?? null,
          deliveryId: message.deliveryId,
        });
      }

      if (workItem.status === "in_review") {
        const notifyEffect = {
          projectId: workItem.projectId,
          provider: message.provider,
          effectKey: prNotifyEffectKey,
        };
        const claimedNotification = await claimReconcileEffect(env.DB, {
          ...notifyEffect,
          nowIso,
        });
        if (claimedNotification) {
          try {
            await stub.notifyReviewersForWorkItem(
              workItem.projectId,
              workItem.id,
              `pr_${message.action}`
            );
          } catch (error) {
            logWarn("vcs_reviewer_notification_failed", {
              projectId: workItem.projectId,
              workItemId: workItem.id,
              prNumber: message.prNumber,
              headSha: message.headSha,
              deliveryId: message.deliveryId,
              reason: `pr_${message.action}`,
              error: sanitizeErrorMessage(error),
            });
          }
        } else {
          logInfo("vcs_reconcile_effect_duplicate_skipped", {
            ...notifyEffect,
            workItemId: workItem.id,
            effectType: "reviewer_notification",
          });
        }
      }
    }

    return {
      handled: true,
      workItemId: workItem.id,
      prNumber: message.prNumber,
      status: workItem.status,
    };
  }

  const upsertResult = await upsertPrLink();
  const mergedGuard = ensureUpsertNotMerged(upsertResult);
  if (mergedGuard) {
    return mergedGuard;
  }

  return {
    handled: true,
    workItemId: workItem.id,
    prNumber: message.prNumber,
    status: workItem.status,
  };
}

async function reconcileCheckEvent(
  env: Env,
  repo: ProjectRepositoryRecord,
  message: Extract<VcsQueueMessage, { kind: "check_run_event" | "check_suite_event" }>,
  installationId: number,
  client: VcsClient | null,
  hasCustomVcsClient = false
): Promise<ReconcileResult> {
  const links = await findPrLinksForCheck(env.DB, repo.id, message.headSha, message.prNumbers);
  if (links.length === 0) {
    return {
      handled: false,
      reason: "pr_link_not_found",
    };
  }

  const providerLabel = getProviderDisplayName(message.provider);
  const nowIso = new Date().toISOString();
  let lastResult: ReconcileResult = {
    handled: true,
  };

  const resolvedLinks: Array<{ link: PullRequestLinkRow; workItem: WorkItemRecord }> = [];
  for (const link of links) {
    const workItem = await getWorkItemById(env.DB, link.work_item_id);
    const mismatch = ensureSameProject(repo, workItem);
    if (mismatch) {
      return mismatch;
    }
    resolvedLinks.push({ link, workItem });
  }

  const trimmedMessageSha = message.headSha.trim();
  const hasMessageHeadSha = trimmedMessageSha.length > 0;
  const matchingLinks = resolvedLinks.filter(({ link }) => {
    const hasLinkHeadSha = link.head_sha.trim().length > 0;
    if (hasLinkHeadSha && hasMessageHeadSha && link.head_sha !== message.headSha) {
      logInfo("vcs_reconcile_stale_check_sha", {
        projectId: repo.projectId,
        repoId: repo.id,
        prNumber: link.pr_number,
        workItemId: link.work_item_id,
        deliveryId: message.deliveryId,
        checkHeadSha: message.headSha,
        linkHeadSha: link.head_sha,
      });
      return false;
    }
    return true;
  });

  if (matchingLinks.length === 0) {
    return {
      handled: false,
      reason: "stale_head_sha",
    };
  }

  if (!isCompletedCheckEvent(message)) {
    let handledAny = false;
    for (const { link, workItem } of matchingLinks) {
      const updateRes = await env.DB.prepare(
        "UPDATE pull_request_links SET ci_status = ?, last_synced_at = ? WHERE id = ? AND (head_sha = ? OR TRIM(head_sha) = '' OR ? = '')"
      )
        .bind("pending", nowIso, link.id, message.headSha, trimmedMessageSha)
        .run();

      if (updateRes.meta?.changes === 0) {
        logInfo("vcs_reconcile_stale_check_sha", {
          projectId: repo.projectId,
          repoId: repo.id,
          prNumber: link.pr_number,
          workItemId: link.work_item_id,
          deliveryId: message.deliveryId,
          checkHeadSha: message.headSha,
          linkHeadSha: link.head_sha,
        });
        continue;
      }

      handledAny = true;
      await upsertTrackingComment({
        env,
        client,
        owner: message.owner,
        repo: message.repo,
        installationId,
        workItem,
        prNumber: link.pr_number,
        headSha: message.headSha,
        ciStatus: "pending",
        verificationR2Key: link.verification_r2_key,
        deliveryId: message.deliveryId,
      });
      lastResult = {
        handled: true,
        workItemId: workItem.id,
        prNumber: link.pr_number,
        status: workItem.status,
        autoMergeEnabled: false,
      };
    }

    if (!handledAny) {
      return {
        handled: false,
        reason: "stale_head_sha",
      };
    }

    return lastResult;
  }

  const ciStatus = mapCheckConclusion(message.conclusion);
  let handledAny = false;
  for (const { link, workItem } of matchingLinks) {
    const isCiStatusTransition = link.ci_status !== ciStatus;
    const effectKey = `checks_${ciStatus}:${link.id}:${message.headSha}`;
    const effect = {
      projectId: workItem.projectId,
      provider: message.provider,
      effectKey,
    };
    const shouldEmitTransitionEvent = ciStatus === "success" || ciStatus === "failure";
    const claimedTransitionEvent = shouldEmitTransitionEvent
      ? await claimReconcileEffect(env.DB, { ...effect, nowIso })
      : false;

    const updateRes = await env.DB.prepare(
      "UPDATE pull_request_links SET ci_status = ?, last_synced_at = ? WHERE id = ? AND (head_sha = ? OR TRIM(head_sha) = '' OR ? = '')"
    )
      .bind(ciStatus, nowIso, link.id, message.headSha, trimmedMessageSha)
      .run();

    if (updateRes.meta?.changes === 0) {
      if (claimedTransitionEvent) {
        await releaseReconcileEffect(env.DB, effect);
      }
      logInfo("vcs_reconcile_stale_check_sha", {
        projectId: repo.projectId,
        repoId: repo.id,
        prNumber: link.pr_number,
        workItemId: link.work_item_id,
        deliveryId: message.deliveryId,
        checkHeadSha: message.headSha,
        linkHeadSha: link.head_sha,
      });
      continue;
    }

    handledAny = true;

    const updatedLink: PullRequestLinkRow = {
      ...link,
      ci_status: ciStatus,
      last_synced_at: nowIso,
    };
    const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    let commentStatus: WorkItemStatus = workItem.status;
    let iterationResult: ReconcileResult = {
      handled: true,
      workItemId: workItem.id,
      prNumber: link.pr_number,
      status: workItem.status,
      autoMergeEnabled: false,
    };
    let settled = false;

    if (ciStatus === "success" || ciStatus === "failure") {
      if (claimedTransitionEvent) {
        try {
          await stub.recordProjectEvent({
            projectId: workItem.projectId,
            lane: workItem.lane,
            source: "pr",
            workItemId: workItem.id,
            eventType: "pr_event",
            eventLine: formatGitHubChecksLine(link.pr_number, ciStatus, message.headSha),
            payload: {
              prNumber: link.pr_number,
              action: ciStatus === "success" ? "checks_success" : "checks_failed",
              headSha: message.headSha,
            },
            timestamp: nowIso,
          });
        } catch (error) {
          await releaseReconcileEffect(env.DB, effect);
          throw error;
        }
      } else if (shouldEmitTransitionEvent) {
        logInfo("vcs_reconcile_effect_duplicate_skipped", {
          ...effect,
          workItemId: workItem.id,
          eventType: "pr_event",
          ciStatusTransition: isCiStatusTransition,
        });
      }

      if (workItem.status === "awaiting_external") {
        const resumed = await stub.resumeFromExternal({
          workItemId: workItem.id,
          actorId: `${message.provider}-webhook`,
          outcome: ciStatus,
          reason: `${providerLabel} check concluded with '${ciStatus}' at ${message.headSha}`,
        });
        commentStatus = resumed.status;
        iterationResult = {
          handled: true,
          workItemId: workItem.id,
          prNumber: link.pr_number,
          status: resumed.status,
          autoMergeEnabled: false,
        };
        settled = true;
      }
    }

    if (!settled && ciStatus === "failure" && workItem.status === "in_review") {
      const checkLabel =
        message.kind === "check_run_event"
          ? (message.checkName ?? "check_run")
          : (message.appName ?? "check_suite");
      const detailsSuffix =
        message.kind === "check_run_event" && message.detailsUrl
          ? ` (${message.detailsUrl})`
          : "";
      const fencedBody = fenceUntrustedGitHubText(
        `${providerLabel} check '${checkLabel}' concluded with '${message.conclusion ?? "failure"}' at ${message.headSha}.${detailsSuffix}`
      );
      const findingId = `ci-${await sha256Hex(`${message.provider}:${message.deliveryId}:${link.id}`)}`;

      const transitioned = await stub.transitionFromWebhook({
        workItemId: workItem.id,
        expectedStatus: "in_review",
        toStatus: "changes_requested",
        reason: `CI check '${checkLabel}' failed (${message.conclusion ?? "failure"})`,
        incrementFixRound: true,
        reviewFinding: {
          id: findingId,
          actorId: `${message.provider}-ci`,
          verdict: "changes_requested",
          severity: "error",
          body: fencedBody,
          createdAt: nowIso,
        },
      });

      commentStatus = transitioned.status;
      iterationResult = {
        handled: true,
        workItemId: workItem.id,
        prNumber: link.pr_number,
        status: transitioned.status,
        autoMergeEnabled: false,
      };
      settled = true;
    }

    if (!settled && ciStatus === "success") {
      const ciRes = await stub.notifyCiPassed({
        workItemId: workItem.id,
        headSha: message.headSha,
        skipAutoMergeEffect: hasCustomVcsClient,
      });
      const mergeResult = hasCustomVcsClient
        ? await maybeBackendMergePullRequest({
            env,
            repo,
            workItem,
            prLink: updatedLink,
            installationId,
            client,
          })
        : { merged: ciRes.merged, unlockedWorkItemIds: [] };
      if (mergeResult.merged) {
        commentStatus = "done";
        iterationResult = {
          handled: true,
          workItemId: workItem.id,
          prNumber: link.pr_number,
          status: "done",
          autoMergeEnabled: false,
          merged: true,
        };
      } else {
        const autoMergeEnabled = await maybeEnableAutoMerge({
          env,
          repo,
          workItem,
          prLink: updatedLink,
          installationId,
          client,
        });
        iterationResult = {
          handled: true,
          workItemId: workItem.id,
          prNumber: link.pr_number,
          status: workItem.status,
          autoMergeEnabled,
          merged: false,
        };
      }
    }

    await upsertTrackingComment({
      env,
      client,
      owner: message.owner,
      repo: message.repo,
      installationId,
      workItem: { ...workItem, status: commentStatus },
      prNumber: link.pr_number,
      headSha: message.headSha,
      ciStatus,
      verificationR2Key: link.verification_r2_key,
      deliveryId: message.deliveryId,
    });
    lastResult = iterationResult;
  }

  if (!handledAny) {
    return {
      handled: false,
      reason: "stale_head_sha",
    };
  }

  return lastResult;
}

async function reconcilePullRequestReviewEvent(
  env: Env,
  repo: ProjectRepositoryRecord,
  message: Extract<VcsQueueMessage, { kind: "pull_request_review_event" }>,
  installationId: number,
  client: VcsClient | null
): Promise<ReconcileResult> {
  if (message.action !== "submitted") {
    return {
      handled: false,
      reason: "review_not_submitted",
      prNumber: message.prNumber,
    };
  }

  const link = await findPrLinkByNumber(env.DB, repo.id, message.prNumber);
  if (!link) {
    return {
      handled: false,
      reason: "pr_link_not_found",
      prNumber: message.prNumber,
    };
  }

  const providerLabel = getProviderDisplayName(message.provider);
  const workItem = await getWorkItemById(env.DB, link.work_item_id);
  const mismatch = ensureSameProject(repo, workItem);
  if (mismatch) {
    return mismatch;
  }
  const reviewState = message.reviewState.toLowerCase();
  const rawBody = message.body.trim();
  const bodyToFence =
    rawBody.length > 0
      ? rawBody
      : `${providerLabel} review '${reviewState}' submitted by @${message.authorLogin}`;
  const fencedBody = fenceUntrustedGitHubText(bodyToFence);

  const verdict =
    reviewState === "changes_requested"
      ? "changes_requested"
      : reviewState === "approved"
        ? "approved"
        : "comment";
  const severity = reviewState === "changes_requested" ? "error" : "info";
  const nowIso = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO review_findings (
      id, work_item_id, actor_id, verdict, file_path, line_number, severity, body, is_resolved, created_at
    ) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 0, ?)`
  )
    .bind(
      generateUlid(),
      workItem.id,
      `${message.provider}-reviewer`,
      verdict,
      severity,
      fencedBody,
      nowIso
    )
    .run();

  const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);

  await stub.recordProjectEvent({
    projectId: workItem.projectId,
    lane: workItem.lane,
    source: "pr",
    workItemId: workItem.id,
    eventType: "pr_event",
    eventLine: formatGitHubPrReviewLine(
      message.prNumber,
      message.authorLogin,
      message.reviewState,
      rawBody
    ),
    payload: {
      prNumber: message.prNumber,
      authorLogin: message.authorLogin,
      reviewState: message.reviewState,
    },
    timestamp: nowIso,
  });

  const prLabel = message.provider === "gitlab" ? `MR !${message.prNumber}` : `PR #${message.prNumber}`;

  if (
    reviewState === "changes_requested" &&
    (workItem.status === "in_review" || workItem.status === "awaiting_human_approval")
  ) {
    const transitioned = await stub.transitionFromWebhook({
      workItemId: workItem.id,
      toStatus: "changes_requested",
      reason: `${providerLabel} ${prLabel} review requested changes by @${message.authorLogin}`,
      incrementFixRound: true,
    });
    return {
      handled: true,
      workItemId: workItem.id,
      prNumber: message.prNumber,
      status: transitioned.status,
    };
  }

  if (reviewState === "approved") {
    // Fail closed: external VCS approvals cannot satisfy human approval gates without an explicit verified identity mapping.
    const mergeResult = await maybeBackendMergePullRequest({
      env,
      repo,
      workItem,
      prLink: link,
      installationId,
      client,
    });
    if (mergeResult.merged) {
      return {
        handled: true,
        workItemId: workItem.id,
        prNumber: message.prNumber,
        status: "done",
        autoMergeEnabled: false,
        merged: true,
      };
    }

    const autoMergeEnabled = await maybeEnableAutoMerge({
      env,
      repo,
      workItem,
      prLink: link,
      installationId,
      client,
    });

    return {
      handled: true,
      workItemId: workItem.id,
      prNumber: message.prNumber,
      status: workItem.status,
      autoMergeEnabled,
      merged: false,
    };
  }

  return {
    handled: true,
    workItemId: workItem.id,
    prNumber: message.prNumber,
    status: workItem.status,
  };
}

async function reconcileIssueCommentEvent(
  env: Env,
  repo: ProjectRepositoryRecord,
  message: Extract<VcsQueueMessage, { kind: "issue_comment_event" }>
): Promise<ReconcileResult> {
  if (isTrackingCommentBody(message.body)) {
    return {
      handled: false,
      reason: "ignored_tracking_comment",
      prNumber: message.prNumber,
    };
  }

  const link = await findPrLinkByNumber(env.DB, repo.id, message.prNumber);
  if (!link) {
    return {
      handled: false,
      reason: "pr_link_not_found",
      prNumber: message.prNumber,
    };
  }

  const workItem = await getWorkItemById(env.DB, link.work_item_id);
  const mismatch = ensureSameProject(repo, workItem);
  if (mismatch) {
    return mismatch;
  }
  const fencedBody = fenceUntrustedGitHubText(message.body);
  const nowIso = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO review_findings (
      id, work_item_id, actor_id, verdict, file_path, line_number, severity, body, is_resolved, created_at
    ) VALUES (?, ?, ?, 'comment', NULL, NULL, 'info', ?, 0, ?)`
  )
    .bind(generateUlid(), link.work_item_id, `${message.provider}-reviewer`, fencedBody, nowIso)
    .run();

  const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
  await stub.recordProjectEvent({
    projectId: workItem.projectId,
    lane: workItem.lane,
    source: "pr",
    workItemId: workItem.id,
    eventType: "pr_event",
    eventLine: formatGitHubIssueCommentLine(
      message.prNumber,
      message.authorLogin,
      message.body
    ),
    payload: {
      prNumber: message.prNumber,
      authorLogin: message.authorLogin,
    },
    timestamp: nowIso,
  });

  return {
    handled: true,
    workItemId: link.work_item_id,
    prNumber: message.prNumber,
  };
}

/** Reconciles a normalized VCS queue event against D1, ProjectCoordinatorDO, and the provider API. */
export async function reconcileVcsEvent(
  env: Env,
  message: VcsQueueMessage,
  options?: ReconcileOptions
): Promise<ReconcileResult> {
  const integration = await getResolvedProjectVcsConfig(env, message.projectId, {
    decrypt: ["privateKeyPem", "accessToken"],
  });
  if (!integration.enabled || integration.provider !== message.provider) {
    return {
      handled: false,
      reason: "vcs_provider_disabled",
    };
  }

  const repo = await findRepository(env.DB, {
    projectId: message.projectId,
    provider: message.provider,
    owner: message.owner,
    repo: message.repo,
  });
  if (!repo) {
    logInfo("vcs_reconcile_unknown_repo", {
      projectId: message.projectId,
      provider: message.provider,
      owner: message.owner,
      repo: message.repo,
      deliveryId: message.deliveryId,
    });
    return {
      handled: false,
      reason: "unknown_repo",
    };
  }

  const installationId =
    message.installationId > 0
      ? message.installationId
      : repo.installationId > 0
        ? repo.installationId
        : integration.provider === "github"
          ? (integration.config.defaultInstallationId ?? 0)
          : 0;

  const client = options?.vcsClient
    ? options.vcsClient
    : createOptionalClient({
        integration,
        options,
        allowLocalHttp: env.DEV_BYPASS_AUTH === "true",
        installationId,
      });

  if (
    !options?.vcsClient &&
    !client &&
    integration.provider === "github" &&
    installationId <= 0 &&
    !integration.secrets.accessToken &&
    integration.config.appId &&
    integration.secrets.privateKeyPem
  ) {
    logWarn("vcs_reconcile_missing_installation_id", {
      projectId: message.projectId,
      provider: message.provider,
      repoId: repo.id,
    });
  }

  switch (message.kind) {
    case "pull_request_event":
      return reconcilePullRequestEvent(env, repo, message, installationId, client);
    case "check_run_event":
    case "check_suite_event":
      return reconcileCheckEvent(
        env,
        repo,
        message,
        installationId,
        client,
        Boolean(options?.vcsClient)
      );
    case "pull_request_review_event":
      return reconcilePullRequestReviewEvent(env, repo, message, installationId, client);
    case "issue_comment_event":
      return reconcileIssueCommentEvent(env, repo, message);
    default: {
      const _exhaustive: never = message;
      return _exhaustive;
    }
  }
}

/** Null when the left join misses the work item or the stored key is blank. */
export function reconcileJoinedItemKey(itemKey: string | null | undefined): string | null {
  return itemKey && itemKey.length > 0 ? itemKey : null;
}

/** Polls VCS providers for stale `open` PR/MR links and reconciles merged or closed states. */
export async function reconcileStaleOpenPrLinks(
  env: Env,
  options?: ReconcileStaleOpenPrLinksOptions
): Promise<ReconcileStalePrsResult> {
  const input = ReconcileStalePrsInputSchema.parse({
    minAgeSeconds: options?.minAgeSeconds,
    limit: options?.limit,
    dryRun: options?.dryRun,
  });
  const now = options?.now ?? new Date();
  const nowIso = now.toISOString();
  const cutoffIso = new Date(now.getTime() - input.minAgeSeconds * 1000).toISOString();

  const whereProject = options?.projectId ? " AND r.project_id = ?" : "";
  const bindings: Array<string | number> = options?.projectId
    ? [cutoffIso, options.projectId, input.limit]
    : [cutoffIso, input.limit];

  const queryRes = await env.DB.prepare(
    `SELECT
      p.id,
      p.work_item_id,
      p.repo_id,
      p.pr_number,
      p.pr_url,
      p.branch_name,
      p.head_sha,
      p.pr_state,
      p.ci_status,
      p.verification_r2_key,
      p.last_synced_at,
      r.project_id AS repo_project_id,
      r.provider AS repo_provider,
      r.github_owner AS repo_owner,
      r.github_repo AS repo_name,
      r.default_branch AS repo_default_branch,
      r.installation_id AS repo_installation_id,
      r.auto_merge_enabled AS repo_auto_merge_enabled,
      w.item_key AS item_key
    FROM pull_request_links p
    INNER JOIN project_repositories r ON r.id = p.repo_id
    LEFT JOIN work_items w ON w.id = p.work_item_id
    WHERE p.pr_state = 'open'
      AND p.last_synced_at <= ?${whereProject}
    ORDER BY p.last_synced_at ASC, p.id ASC
    LIMIT ?`
  )
    .bind(...bindings)
    .all();

  const integrationCache = new Map<
    string,
    { ok: true; config: ResolvedProjectVcsConfig } | { ok: false; error: string }
  >();
  const clientCache = new Map<string, VcsClient | null>();
  const items: ReconcileStalePrsItem[] = [];
  let merged = 0;
  let closed = 0;
  let stillOpen = 0;
  let skipped = 0;
  let errors = 0;

  const record = (item: ReconcileStalePrsItem) => {
    items.push(item);
    switch (item.outcome) {
      case "merged":
        merged += 1;
        break;
      case "closed":
        closed += 1;
        break;
      case "still_open":
        stillOpen += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
      case "error":
        errors += 1;
        break;
      default: {
        const _exhaustive: never = item.outcome;
        return _exhaustive;
      }
    }
  };

  for (const rawRow of queryRes.results) {
    const row = StaleOpenPrLinkRowSchema.parse(rawRow);
    const provider: ActiveVcsProviderId =
      row.repo_provider === undefined || row.repo_provider === null
        ? "github"
        : ActiveVcsProviderIdSchema.parse(row.repo_provider);
    const repo: ProjectRepositoryRecord = {
      id: row.repo_id,
      projectId: row.repo_project_id,
      provider,
      owner: row.repo_owner,
      repo: row.repo_name,
      defaultBranch: row.repo_default_branch,
      installationId: row.repo_installation_id,
      autoMergeEnabled: row.repo_auto_merge_enabled === 1,
    };
    const baseItem = {
      projectId: repo.projectId,
      repoId: repo.id,
      provider: repo.provider,
      owner: repo.owner,
      repo: repo.repo,
      prNumber: row.pr_number,
      workItemId: row.work_item_id,
      itemKey: reconcileJoinedItemKey(row.item_key),
    };

    let cachedIntegration = integrationCache.get(repo.projectId);
    if (!cachedIntegration) {
      try {
        const config = await getResolvedProjectVcsConfig(env, repo.projectId, {
          decrypt: ["privateKeyPem", "accessToken"],
        });
        cachedIntegration = { ok: true, config };
      } catch (err) {
        const sanitized = sanitizeErrorMessage(err);
        logWarn("vcs_stale_pr_reconcile_failed", {
          projectId: repo.projectId,
          repoId: repo.id,
          provider: repo.provider,
          prNumber: row.pr_number,
          workItemId: row.work_item_id,
          error: sanitized,
        });
        cachedIntegration = { ok: false, error: sanitized };
      }
      integrationCache.set(repo.projectId, cachedIntegration);
    }

    if (!cachedIntegration.ok) {
      record({
        ...baseItem,
        prState: null,
        outcome: "error",
        error: cachedIntegration.error,
      });
      continue;
    }

    const integration = cachedIntegration.config;
    if (!integration.enabled || integration.provider !== repo.provider) {
      record({
        ...baseItem,
        prState: null,
        outcome: "skipped",
        reason: "vcs_provider_disabled",
      });
      continue;
    }

    const installationId =
      repo.installationId > 0
        ? repo.installationId
        : integration.provider === "github"
          ? (integration.config.defaultInstallationId ?? 0)
          : 0;

    let client: VcsClient | null;
    if (options?.vcsClient) {
      client = options.vcsClient;
    } else {
      const cacheKey = `${repo.projectId}:${installationId}`;
      if (clientCache.has(cacheKey)) {
        client = clientCache.get(cacheKey) ?? null;
      } else {
        try {
          client = createOptionalClient({
            integration,
            options: { fetchImpl: options?.fetchImpl },
            allowLocalHttp: env.DEV_BYPASS_AUTH === "true",
            installationId,
          });
        } catch (err) {
          const sanitized = sanitizeErrorMessage(err);
          logWarn("vcs_stale_pr_reconcile_failed", {
            projectId: repo.projectId,
            repoId: repo.id,
            provider: repo.provider,
            prNumber: row.pr_number,
            workItemId: row.work_item_id,
            error: sanitized,
          });
          clientCache.set(cacheKey, null);
          record({
            ...baseItem,
            prState: null,
            outcome: "error",
            error: sanitized,
          });
          continue;
        }
        clientCache.set(cacheKey, client);
      }
    }

    if (!client) {
      record({
        ...baseItem,
        prState: null,
        outcome: "skipped",
        reason: "vcs_client_unavailable",
      });
      continue;
    }

    try {
      const snapshot = await client.getPullRequest({
        owner: repo.owner,
        repo: repo.repo,
        prNumber: row.pr_number,
        installationId,
      });

      if (snapshot.state === "merged" || snapshot.merged) {
        if (input.dryRun) {
          record({
            ...baseItem,
            prState: "merged",
            outcome: "merged",
            reason: "dry_run",
          });
          continue;
        }
        const res = await reconcilePullRequestEvent(
          env,
          repo,
          {
            kind: "pull_request_event",
            provider: repo.provider,
            projectId: repo.projectId,
            deliveryId: `reconcile-stale-${repo.id}-${row.pr_number}-${nowIso}`,
            installationId,
            owner: repo.owner,
            repo: repo.repo,
            action: "closed",
            prNumber: snapshot.prNumber,
            prUrl: snapshot.prUrl || row.pr_url,
            prBody: null,
            branchName: snapshot.branchName || row.branch_name,
            headSha: snapshot.headSha || row.head_sha,
            prState: "merged",
            merged: true,
            mergedAt: snapshot.mergedAt ?? nowIso,
          },
          installationId,
          null
        );
        if (!res.handled) {
          record({
            ...baseItem,
            prState: "merged",
            outcome: "skipped",
            reason: res.reason,
            ...(res.status !== undefined ? { status: res.status } : {}),
          });
        } else {
          record({
            ...baseItem,
            prState: "merged",
            outcome: "merged",
            ...(res.status !== undefined ? { status: res.status } : {}),
          });
        }
        continue;
      }

      if (snapshot.state === "closed") {
        if (input.dryRun) {
          record({
            ...baseItem,
            prState: "closed",
            outcome: "closed",
            reason: "dry_run",
          });
          continue;
        }
        const res = await reconcilePullRequestEvent(
          env,
          repo,
          {
            kind: "pull_request_event",
            provider: repo.provider,
            projectId: repo.projectId,
            deliveryId: `reconcile-stale-${repo.id}-${row.pr_number}-${nowIso}`,
            installationId,
            owner: repo.owner,
            repo: repo.repo,
            action: "closed",
            prNumber: snapshot.prNumber,
            prUrl: snapshot.prUrl || row.pr_url,
            prBody: null,
            branchName: snapshot.branchName || row.branch_name,
            headSha: snapshot.headSha || row.head_sha,
            prState: "closed",
            merged: false,
            mergedAt: null,
          },
          installationId,
          null
        );
        if (!res.handled) {
          record({
            ...baseItem,
            prState: "closed",
            outcome: "skipped",
            reason: res.reason,
            ...(res.status !== undefined ? { status: res.status } : {}),
          });
        } else {
          record({
            ...baseItem,
            prState: "closed",
            outcome: "closed",
            ...(res.status !== undefined ? { status: res.status } : {}),
          });
        }
        continue;
      }

      if (input.dryRun) {
        record({
          ...baseItem,
          prState: "open",
          outcome: "still_open",
          reason: "dry_run",
        });
        continue;
      }

      const bumpRes = await env.DB.prepare(
        "UPDATE pull_request_links SET last_synced_at = ? WHERE id = ? AND pr_state = 'open'"
      )
        .bind(nowIso, row.id)
        .run();

      if (bumpRes.meta?.changes === 0) {
        record({
          ...baseItem,
          prState: "open",
          outcome: "skipped",
          reason: "pr_state_changed",
        });
      } else {
        record({
          ...baseItem,
          prState: "open",
          outcome: "still_open",
        });
      }
    } catch (err) {
      const sanitized = sanitizeErrorMessage(err);
      logWarn("vcs_stale_pr_reconcile_failed", {
        projectId: repo.projectId,
        repoId: repo.id,
        provider: repo.provider,
        prNumber: row.pr_number,
        workItemId: row.work_item_id,
        error: sanitized,
      });
      record({
        ...baseItem,
        prState: null,
        outcome: "error",
        error: sanitized,
      });
    }
  }

  return {
    dryRun: input.dryRun,
    scanned: items.length,
    merged,
    closed,
    stillOpen,
    skipped,
    errors,
    items,
  };
}
