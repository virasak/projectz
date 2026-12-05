import { z } from "zod";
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
  ApprovalGateRowSchema,
  ProjectRepositoryRowSchema,
  PullRequestLinkRowSchema,
} from "../domain/schemas";
import type {
  GitHubQueueMessage,
  ProjectRepositoryRecord,
  WorkItemRecord,
  WorkItemStatus,
} from "../domain/types";
import { generateUlid } from "../domain/ulid";
import { GitHubClient } from "../github/client";
import { extractWorkItemKey } from "../github/parser";
import { logInfo } from "../lib/logger";
import { getWorkItemById, mapActorRow, mapRepositoryRow, mapWorkItemRow } from "../services/work-items";

const CountRowSchema = z.object({
  cnt: z.number(),
});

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
  githubClient?: GitHubClient;
};

export type ReconcileResult = {
  handled: boolean;
  reason?: string;
  workItemId?: string;
  prNumber?: number;
  status?: WorkItemStatus;
  autoMergeEnabled?: boolean;
};

type PullRequestLinkRow = z.infer<typeof PullRequestLinkRowSchema>;

async function findRepository(
  db: D1Database,
  owner: string,
  repo: string
): Promise<ProjectRepositoryRecord | null> {
  const raw = await db
    .prepare(
      "SELECT * FROM project_repositories WHERE LOWER(github_owner) = LOWER(?) AND LOWER(github_repo) = LOWER(?) LIMIT 1"
    )
    .bind(owner, repo)
    .first();
  if (!raw) {
    return null;
  }
  ProjectRepositoryRowSchema.parse(raw);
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

async function resolveMatchedActor(
  db: D1Database,
  githubLogin: string
): Promise<{ id: string; role: string } | null> {
  const raw = await db
    .prepare(
      "SELECT id, display_name, role, token_hash, scopes_json, is_active, created_at FROM actors WHERE id = ? AND is_active = 1 LIMIT 1"
    )
    .bind(githubLogin)
    .first();
  if (!raw) {
    return null;
  }
  const actor = mapActorRow(raw);
  return { id: actor.id, role: actor.role };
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

function hasAppCredentials(env: Env): boolean {
  return Boolean(env.GITHUB_APP_ID?.trim() && env.GITHUB_APP_PRIVATE_KEY?.trim());
}

function createOptionalClient(env: Env, options?: ReconcileOptions): GitHubClient | null {
  if (options?.githubClient) {
    return options.githubClient;
  }
  if (!hasAppCredentials(env)) {
    return null;
  }
  return new GitHubClient(env, { fetchImpl: options?.fetchImpl });
}

async function maybeEnableAutoMerge(params: {
  env: Env;
  repo: ProjectRepositoryRecord;
  workItem: WorkItemRecord;
  prLink: PullRequestLinkRow;
  installationId: number;
  client: GitHubClient | null;
}): Promise<boolean> {
  if (!params.repo.autoMergeEnabled || !params.client) {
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
    return false;
  }

  await params.client.enablePullRequestAutoMerge({
    owner: params.repo.githubOwner,
    repo: params.repo.githubRepo,
    prNumber: params.prLink.pr_number,
    installationId: params.installationId,
  });

  return true;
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

async function reconcilePullRequestEvent(
  env: Env,
  repo: ProjectRepositoryRecord,
  message: Extract<GitHubQueueMessage, { kind: "pull_request_event" }>,
  installationId: number,
  client: GitHubClient | null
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

  const nowIso = new Date().toISOString();
  const prState: "open" | "closed" | "merged" =
    message.action === "closed" && message.merged
      ? "merged"
      : message.action === "closed"
        ? "closed"
        : "open";

  await env.DB.prepare(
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
      last_synced_at = excluded.last_synced_at`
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

  const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);

  if (message.action === "closed" && message.merged) {
    const mergedResult = await stub.markMergedAndUnlock({
      workItemId: workItem.id,
      prNumber: message.prNumber,
      mergedAt: message.mergedAt ?? nowIso,
    });
    await stub.recordProjectEvent({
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
    });
    return {
      handled: true,
      workItemId: workItem.id,
      prNumber: message.prNumber,
      status: mergedResult.status,
    };
  }

  if (message.action === "closed") {
    await stub.recordProjectEvent({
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
    });
  } else if (
    message.action === "opened" ||
    message.action === "reopened" ||
    message.action === "synchronize"
  ) {
    await stub.recordProjectEvent({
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
    });

    if (client) {
      const syncedLink = await findPrLinkByNumber(env.DB, repo.id, message.prNumber);
      const body = buildTrackingCommentBody({
        env,
        workItem,
        headSha: message.headSha,
        ciStatus: syncedLink?.ci_status ?? "pending",
        verificationR2Key: syncedLink?.verification_r2_key ?? null,
      });
      await client.upsertPrComment({
        owner: message.owner,
        repo: message.repo,
        prNumber: message.prNumber,
        body,
        installationId,
      });
    }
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
  message: Extract<GitHubQueueMessage, { kind: "check_run_event" | "check_suite_event" }>,
  installationId: number,
  client: GitHubClient | null
): Promise<ReconcileResult> {
  if (message.status !== "completed" || (message.action && message.action !== "completed")) {
    return {
      handled: false,
      reason: "check_not_completed",
    };
  }

  const links = await findPrLinksForCheck(env.DB, repo.id, message.headSha, message.prNumbers);
  if (links.length === 0) {
    return {
      handled: false,
      reason: "pr_link_not_found",
    };
  }

  const ciStatus = mapCheckConclusion(message.conclusion);
  const nowIso = new Date().toISOString();
  let lastResult: ReconcileResult = {
    handled: true,
  };

  for (const link of links) {
    await env.DB.prepare(
      "UPDATE pull_request_links SET ci_status = ?, last_synced_at = ? WHERE id = ?"
    )
      .bind(ciStatus, nowIso, link.id)
      .run();

    const updatedLink: PullRequestLinkRow = {
      ...link,
      ci_status: ciStatus,
      last_synced_at: nowIso,
    };
    const workItem = await getWorkItemById(env.DB, link.work_item_id);
    const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);

    if (ciStatus === "success" || ciStatus === "failure") {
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

      if (workItem.status === "awaiting_external") {
        const resumed = await stub.resumeFromExternal({
          workItemId: workItem.id,
          actorId: "github-webhook",
          outcome: ciStatus,
          reason: `GitHub check concluded with '${ciStatus}' at ${message.headSha}`,
        });
        lastResult = {
          handled: true,
          workItemId: workItem.id,
          prNumber: link.pr_number,
          status: resumed.status,
          autoMergeEnabled: false,
        };
        continue;
      }
    }

    if (ciStatus === "failure" && workItem.status === "in_review") {
      const checkLabel =
        message.kind === "check_run_event"
          ? (message.checkName ?? "check_run")
          : (message.appName ?? "check_suite");
      const detailsSuffix =
        message.kind === "check_run_event" && message.detailsUrl
          ? ` (${message.detailsUrl})`
          : "";
      const fencedBody = fenceUntrustedGitHubText(
        `GitHub check '${checkLabel}' concluded with '${message.conclusion ?? "failure"}' at ${message.headSha}.${detailsSuffix}`
      );

      await env.DB.prepare(
        `INSERT INTO review_findings (
          id, work_item_id, actor_id, verdict, file_path, line_number, severity, body, is_resolved, created_at
        ) VALUES (?, ?, 'github-ci', 'changes_requested', NULL, NULL, 'error', ?, 0, ?)`
      )
        .bind(generateUlid(), workItem.id, fencedBody, nowIso)
        .run();

      const transitioned = await stub.transitionFromWebhook({
        workItemId: workItem.id,
        toStatus: "changes_requested",
        reason: `CI check '${checkLabel}' failed (${message.conclusion ?? "failure"})`,
        incrementFixRound: true,
      });

      lastResult = {
        handled: true,
        workItemId: workItem.id,
        prNumber: link.pr_number,
        status: transitioned.status,
        autoMergeEnabled: false,
      };
      continue;
    }

    if (ciStatus === "success") {
      const autoMergeEnabled = await maybeEnableAutoMerge({
        env,
        repo,
        workItem,
        prLink: updatedLink,
        installationId,
        client,
      });
      lastResult = {
        handled: true,
        workItemId: workItem.id,
        prNumber: link.pr_number,
        status: workItem.status,
        autoMergeEnabled,
      };
      continue;
    }

    lastResult = {
      handled: true,
      workItemId: workItem.id,
      prNumber: link.pr_number,
      status: workItem.status,
      autoMergeEnabled: false,
    };
  }

  return lastResult;
}

async function reconcilePullRequestReviewEvent(
  env: Env,
  repo: ProjectRepositoryRecord,
  message: Extract<GitHubQueueMessage, { kind: "pull_request_review_event" }>,
  installationId: number,
  client: GitHubClient | null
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

  const workItem = await getWorkItemById(env.DB, link.work_item_id);
  const matchedActor = await resolveMatchedActor(env.DB, message.authorLogin);
  const reviewState = message.reviewState.toLowerCase();
  const rawBody = message.body.trim();
  const bodyToFence =
    rawBody.length > 0
      ? rawBody
      : `GitHub review '${reviewState}' submitted by @${message.authorLogin}`;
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
      matchedActor?.id ?? "github-reviewer",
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

  if (
    reviewState === "changes_requested" &&
    (workItem.status === "in_review" || workItem.status === "awaiting_human_approval")
  ) {
    const transitioned = await stub.transitionFromWebhook({
      workItemId: workItem.id,
      toStatus: "changes_requested",
      reason: `GitHub PR #${message.prNumber} review requested changes by @${message.authorLogin}`,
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
    const canApproveAsHuman = matchedActor
      ? matchedActor.role === "human"
      : !message.authorLogin.endsWith("[bot]");
    let currentStatus = workItem.status;

    if (canApproveAsHuman) {
      const pendingGatesRes = await env.DB.prepare(
        "SELECT * FROM approval_gates WHERE work_item_id = ? AND gate_type = 'pr_merge' AND status = 'pending' ORDER BY created_at ASC"
      )
        .bind(workItem.id)
        .all();

      for (const rawGate of pendingGatesRes.results) {
        const gate = ApprovalGateRowSchema.parse(rawGate);
        const decided = await stub.decideApprovalGate({
          gateId: gate.id,
          actorId: matchedActor?.id ?? `github:${message.authorLogin}`,
          actorRole: "human",
          decision: "approved",
          decisionNote: `Approved via GitHub PR #${message.prNumber} review by @${message.authorLogin}`,
        });
        currentStatus = decided.status;
      }
    }

    const refreshedItem = await getWorkItemById(env.DB, workItem.id);
    const autoMergeEnabled = await maybeEnableAutoMerge({
      env,
      repo,
      workItem: refreshedItem,
      prLink: link,
      installationId,
      client,
    });

    return {
      handled: true,
      workItemId: workItem.id,
      prNumber: message.prNumber,
      status: currentStatus,
      autoMergeEnabled,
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
  message: Extract<GitHubQueueMessage, { kind: "issue_comment_event" }>
): Promise<ReconcileResult> {
  const link = await findPrLinkByNumber(env.DB, repo.id, message.prNumber);
  if (!link) {
    return {
      handled: false,
      reason: "pr_link_not_found",
      prNumber: message.prNumber,
    };
  }

  const matchedActor = await resolveMatchedActor(env.DB, message.authorLogin);
  const workItem = await getWorkItemById(env.DB, link.work_item_id);
  const fencedBody = fenceUntrustedGitHubText(message.body);
  const nowIso = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO review_findings (
      id, work_item_id, actor_id, verdict, file_path, line_number, severity, body, is_resolved, created_at
    ) VALUES (?, ?, ?, 'comment', NULL, NULL, 'info', ?, 0, ?)`
  )
    .bind(
      generateUlid(),
      link.work_item_id,
      matchedActor?.id ?? "github-reviewer",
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

/** Reconciles a normalized GitHub queue event against D1, ProjectCoordinatorDO, and GitHub API. */
export async function reconcileGitHubEvent(
  env: Env,
  message: GitHubQueueMessage,
  options?: ReconcileOptions
): Promise<ReconcileResult> {
  const repo = await findRepository(env.DB, message.owner, message.repo);
  if (!repo) {
    logInfo("github_reconcile_unknown_repo", {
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
    message.installationId > 0 ? message.installationId : repo.installationId;
  const client = createOptionalClient(env, options);

  switch (message.kind) {
    case "pull_request_event":
      return reconcilePullRequestEvent(env, repo, message, installationId, client);
    case "check_run_event":
    case "check_suite_event":
      return reconcileCheckEvent(env, repo, message, installationId, client);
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
