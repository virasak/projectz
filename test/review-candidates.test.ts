import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DomainError } from "../src/lib/errors";
import { addProjectRepository, listCandidateReviewItems } from "../src/services/work-items";
import { applyTestMigrations, seedProject } from "./helpers";

async function insertWorkItem(input: {
  id: string;
  projectId: string;
  itemKey: string;
  title?: string;
  type?: "epic" | "feature" | "bug" | "chore" | "spike";
  status: string;
  priority?: number;
  lane?: string | null;
  targetRepoId?: string | null;
  labels?: string[];
  createdAt?: string;
}) {
  const createdAt = input.createdAt ?? "2026-01-01T00:00:00.000Z";
  await env.DB.prepare(
    `INSERT INTO work_items (
      id, project_id, item_key, parent_id, type, title, spec_markdown,
      acceptance_criteria_json, status, priority, target_repo_id, labels_json,
      lane, is_brief, external_wait_json, budget_json,
      attempts_used, fix_rounds_used, turns_used, cost_usd_used,
      active_lease_actor_id, active_fencing_token, lease_expires_at,
      created_by, created_at, updated_at
    ) VALUES (?, ?, ?, NULL, ?, ?, 'Spec', '[]', ?, ?, ?, ?, ?, 0, NULL, ?, 0, 0, 0, 0.0, NULL, 0, NULL, 'human-1', ?, ?)`
  )
    .bind(
      input.id,
      input.projectId,
      input.itemKey,
      input.type ?? "feature",
      input.title ?? `Title ${input.itemKey}`,
      input.status,
      input.priority ?? 2,
      input.targetRepoId ?? null,
      JSON.stringify(input.labels ?? []),
      input.lane ?? null,
      JSON.stringify({ maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 }),
      createdAt,
      createdAt
    )
    .run();
}

async function insertPrLink(input: {
  id: string;
  workItemId: string;
  repoId: string;
  prNumber: number;
  branchName?: string;
  headSha: string;
  prState?: "open" | "closed" | "merged";
  lastSyncedAt?: string;
}) {
  await env.DB.prepare(
    `INSERT INTO pull_request_links (
      id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
      pr_state, ci_status, verification_r2_key, last_synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'success', NULL, ?)`
  )
    .bind(
      input.id,
      input.workItemId,
      input.repoId,
      input.prNumber,
      `https://github.com/acme/repo/pull/${input.prNumber}`,
      input.branchName ?? `feat/${input.prNumber}`,
      input.headSha,
      input.prState ?? "open",
      input.lastSyncedAt ?? "2026-01-01T00:00:00.000Z"
    )
    .run();
}

async function insertCheckpoint(input: {
  id: string;
  workItemId: string;
  gitBranch?: string | null;
  gitHeadSha?: string | null;
  createdAt?: string;
}) {
  await env.DB.prepare(
    `INSERT INTO agent_checkpoints (
      id, work_item_id, fencing_token, actor_id, summary, decisions_json,
      files_touched_json, git_branch, git_head_sha, next_step,
      turns_used_delta, cost_usd_delta, artifact_r2_key, created_at
    ) VALUES (?, ?, 1, 'builder-1', 'Checkpoint', '[]', '[]', ?, ?, 'Done', 1, 0.1, NULL, ?)`
  )
    .bind(
      input.id,
      input.workItemId,
      input.gitBranch ?? null,
      input.gitHeadSha ?? null,
      input.createdAt ?? "2026-01-01T00:00:00.000Z"
    )
    .run();
}

async function insertVerdict(input: {
  id: string;
  workItemId: string;
  focus?: string;
  verdict: "pass" | "block" | "error";
  reviewedSha: string;
  createdAt?: string;
}) {
  await env.DB.prepare(
    `INSERT INTO review_verdicts (
      id, work_item_id, actor_id, focus, is_advisory, verdict, reviewed_sha,
      base_sha, frozen_default_sha, provider, model, summary, error_message, created_at
    ) VALUES (?, ?, 'reviewer-1', ?, 0, ?, ?, NULL, NULL, NULL, NULL, '', NULL, ?)`
  )
    .bind(
      input.id,
      input.workItemId,
      input.focus ?? "code",
      input.verdict,
      input.reviewedSha,
      input.createdAt ?? "2026-01-01T00:00:00.000Z"
    )
    .run();
}

describe("listCandidateReviewItems", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("validates project existence and short-circuits empty workItemIds", async () => {
    await expect(
      listCandidateReviewItems(env.DB, { projectId: "missing-proj" })
    ).rejects.toBeInstanceOf(DomainError);

    const project = await seedProject({ key: "REVQ" });
    const empty = await listCandidateReviewItems(env.DB, {
      projectId: project.id,
      workItemIds: [],
    });
    expect(empty).toEqual([]);
  });

  it("resolves headSha, PR/checkpoint fallback, verdicts, retries, focus, lane, and ordering", async () => {
    const project = await seedProject({ key: "REVC" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "review-app",
    });

    await insertWorkItem({
      id: "wi-ready",
      projectId: project.id,
      itemKey: "REVC-1",
      status: "ready",
      priority: 0,
    });

    await insertWorkItem({
      id: "wi-no-sha",
      projectId: project.id,
      itemKey: "REVC-2",
      status: "in_review",
      priority: 0,
      lane: "backend",
    });
    await insertPrLink({
      id: "pr-closed",
      workItemId: "wi-no-sha",
      repoId: repo.id,
      prNumber: 10,
      headSha: "closedsha1234",
      prState: "closed",
    });

    await insertWorkItem({
      id: "wi-pr-wins",
      projectId: project.id,
      itemKey: "REVC-3",
      status: "in_review",
      priority: 2,
      lane: "backend",
      targetRepoId: repo.id,
      labels: ["api", "urgent"],
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await insertCheckpoint({
      id: "cp-old",
      workItemId: "wi-pr-wins",
      gitBranch: "cp-branch",
      gitHeadSha: "cpsha1111111",
      createdAt: "2026-01-01T00:02:00.000Z",
    });
    await insertPrLink({
      id: "pr-11",
      workItemId: "wi-pr-wins",
      repoId: repo.id,
      prNumber: 11,
      branchName: "pr-branch-old",
      headSha: "prshaold1111",
      lastSyncedAt: "2026-01-01T00:02:00.000Z",
    });
    await insertPrLink({
      id: "pr-12",
      workItemId: "wi-pr-wins",
      repoId: repo.id,
      prNumber: 12,
      branchName: "pr-branch-new",
      headSha: " prshanew2222 ",
      lastSyncedAt: "2026-01-01T00:03:00.000Z",
    });
    await insertPrLink({
      id: "pr-13-empty",
      workItemId: "wi-pr-wins",
      repoId: repo.id,
      prNumber: 13,
      branchName: "pr-branch-empty",
      headSha: "   ",
      lastSyncedAt: "2026-01-01T00:04:00.000Z",
    });
    await insertVerdict({
      id: "v-prev-block",
      workItemId: "wi-pr-wins",
      focus: "code",
      verdict: "block",
      reviewedSha: "prshaold1111",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await insertVerdict({
      id: "v-cur-error-1",
      workItemId: "wi-pr-wins",
      focus: "code",
      verdict: "error",
      reviewedSha: "prshanew2222",
      createdAt: "2026-01-01T00:04:00.000Z",
    });

    await insertWorkItem({
      id: "wi-cp-only",
      projectId: project.id,
      itemKey: "REVC-4",
      status: "in_review",
      priority: 1,
      lane: "frontend",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await insertCheckpoint({
      id: "cp-valid",
      workItemId: "wi-cp-only",
      gitBranch: "feat/ui",
      gitHeadSha: "uisha1234567",
      createdAt: "2026-01-01T00:02:00.000Z",
    });
    await insertCheckpoint({
      id: "cp-blank",
      workItemId: "wi-cp-only",
      gitBranch: "feat/blank",
      gitHeadSha: "   ",
      createdAt: "2026-01-01T00:03:00.000Z",
    });
    await insertVerdict({
      id: "v-sec-pass",
      workItemId: "wi-cp-only",
      focus: "security",
      verdict: "pass",
      reviewedSha: "uisha1234567",
      createdAt: "2026-01-01T00:03:00.000Z",
    });

    await insertWorkItem({
      id: "wi-already-passed",
      projectId: project.id,
      itemKey: "REVC-5",
      status: "in_review",
      priority: 0,
      lane: "backend",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await insertCheckpoint({
      id: "cp-passed",
      workItemId: "wi-already-passed",
      gitHeadSha: "passedsha123",
    });
    await insertVerdict({
      id: "v-passed",
      workItemId: "wi-already-passed",
      focus: "code",
      verdict: "pass",
      reviewedSha: "passedsha123",
    });

    await insertWorkItem({
      id: "wi-error-exhausted",
      projectId: project.id,
      itemKey: "REVC-6",
      status: "in_review",
      priority: 0,
      lane: "backend",
      createdAt: "2026-01-01T00:02:00.000Z",
    });
    await insertCheckpoint({
      id: "cp-err",
      workItemId: "wi-error-exhausted",
      gitHeadSha: "errsha123456",
    });
    await insertVerdict({
      id: "v-err-1",
      workItemId: "wi-error-exhausted",
      focus: "code",
      verdict: "error",
      reviewedSha: "errsha123456",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await insertVerdict({
      id: "v-err-2",
      workItemId: "wi-error-exhausted",
      focus: "code",
      verdict: "error",
      reviewedSha: "errsha123456",
      createdAt: "2026-01-01T00:02:00.000Z",
    });

    const codeCandidates = await listCandidateReviewItems(env.DB, {
      projectId: project.id,
    });
    expect(codeCandidates).toEqual([
      {
        workItemId: "wi-cp-only",
        itemKey: "REVC-4",
        title: "Title REVC-4",
        type: "feature",
        status: "in_review",
        priority: 1,
        lane: "frontend",
        targetRepoId: null,
        labels: [],
        focus: "code",
        headSha: "uisha1234567",
        branchName: "feat/ui",
        prNumber: null,
        prUrl: null,
        lastReviewedSha: null,
      },
      {
        workItemId: "wi-pr-wins",
        itemKey: "REVC-3",
        title: "Title REVC-3",
        type: "feature",
        status: "in_review",
        priority: 2,
        lane: "backend",
        targetRepoId: repo.id,
        labels: ["api", "urgent"],
        focus: "code",
        headSha: "prshanew2222",
        branchName: "pr-branch-new",
        prNumber: 12,
        prUrl: "https://github.com/acme/repo/pull/12",
        lastReviewedSha: "prshaold1111",
      },
    ]);

    const backendCandidates = await listCandidateReviewItems(env.DB, {
      projectId: project.id,
      lane: "backend",
      limit: 1,
    });
    expect(backendCandidates.map((t) => t.workItemId)).toEqual(["wi-pr-wins"]);

    const retryAllowed = await listCandidateReviewItems(env.DB, {
      projectId: project.id,
      maxErrorRetries: 3,
      workItemIds: ["wi-error-exhausted", "wi-already-passed"],
    });
    expect(retryAllowed.map((t) => t.workItemId)).toEqual(["wi-error-exhausted"]);

    const securityCandidates = await listCandidateReviewItems(env.DB, {
      projectId: project.id,
      focus: " security ",
    });
    expect(securityCandidates.map((t) => t.workItemId)).toEqual([
      "wi-already-passed",
      "wi-error-exhausted",
      "wi-pr-wins",
    ]);
  });

  it("handles > 90 workItemIds across D1 parameter chunks", async () => {
    const project = await seedProject({ key: "CHNK" });
    const ids: string[] = [];
    for (let i = 0; i < 95; i += 1) {
      const id = `wi-chunk-${String(i).padStart(3, "0")}`;
      ids.push(id);
      await insertWorkItem({
        id,
        projectId: project.id,
        itemKey: `CHNK-${i + 1}`,
        status: "in_review",
        priority: i % 5,
        createdAt: `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      });
      await insertCheckpoint({
        id: `cp-chunk-${String(i).padStart(3, "0")}`,
        workItemId: id,
        gitHeadSha: `sha${String(i).padStart(8, "0")}`,
      });
    }

    const candidates = await listCandidateReviewItems(env.DB, {
      projectId: project.id,
      workItemIds: ids,
      limit: 100,
    });
    expect(candidates).toHaveLength(95);
    expect(candidates[0]?.priority).toBe(0);
    expect(candidates[94]?.priority).toBe(4);
  });
});
