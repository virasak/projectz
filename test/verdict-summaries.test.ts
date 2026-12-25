import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MAX_VERDICT_SUMMARY_LENGTH,
  ReviewVerdictSummarySchema,
} from "../src/domain/schemas";
import { getLatestVerdictsByProject } from "../src/services/work-items";
import { applyTestMigrations, parseJsonResponse, seedProject } from "./helpers";

async function insertWorkItem(input: {
  id: string;
  projectId: string;
  itemKey: string;
  status?: string;
  title?: string;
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
    ) VALUES (?, ?, ?, NULL, 'feature', ?, 'Spec', '[]', ?, 2, NULL, '[]', NULL, 0, NULL, ?, 0, 0, 0, 0.0, NULL, 0, NULL, 'human-1', ?, ?)`
  )
    .bind(
      input.id,
      input.projectId,
      input.itemKey,
      input.title ?? `Title ${input.itemKey}`,
      input.status ?? "in_review",
      JSON.stringify({ maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 }),
      createdAt,
      createdAt
    )
    .run();
}

async function insertVerdict(input: {
  id: string;
  workItemId: string;
  actorId?: string;
  focus: string;
  isAdvisory?: boolean;
  verdict: "pass" | "block" | "error";
  reviewedSha: string;
  summary?: string;
  createdAt: string;
}) {
  await env.DB.prepare(
    `INSERT INTO review_verdicts (
      id, work_item_id, actor_id, focus, is_advisory, verdict, reviewed_sha,
      base_sha, frozen_default_sha, provider, model, summary, error_message, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, NULL, ?)`
  )
    .bind(
      input.id,
      input.workItemId,
      input.actorId ?? "reviewer-1",
      input.focus,
      input.isAdvisory ? 1 : 0,
      input.verdict,
      input.reviewedSha,
      input.summary ?? "",
      input.createdAt
    )
    .run();
}

async function insertFinding(input: {
  id: string;
  workItemId: string;
  verdictId: string | null;
  verdict: "approved" | "changes_requested" | "comment";
  severity: "info" | "warning" | "error" | "critical";
  body?: string;
}) {
  await env.DB.prepare(
    `INSERT INTO review_findings (
      id, work_item_id, actor_id, verdict, verdict_id, rule_name,
      file_path, line_number, severity, body, is_resolved, created_at
    ) VALUES (?, ?, 'reviewer-1', ?, ?, NULL, 'src/index.ts', 1, ?, ?, 0, '2026-01-01T00:00:00.000Z')`
  )
    .bind(
      input.id,
      input.workItemId,
      input.verdict,
      input.verdictId,
      input.severity,
      input.body ?? "Finding body"
    )
    .run();
}

async function insertApprovalGate(input: {
  id: string;
  workItemId: string;
  status?: "pending" | "approved" | "rejected";
}) {
  await env.DB.prepare(
    `INSERT INTO approval_gates (
      id, work_item_id, gate_type, reason, requested_by, status,
      decided_by, decision_note, created_at, decided_at
    ) VALUES (?, ?, 'trust_boundary', 'Needs review', 'builder-1', ?, NULL, NULL, '2026-01-01T00:05:00.000Z', NULL)`
  )
    .bind(input.id, input.workItemId, input.status ?? "pending")
    .run();
}

describe("ReviewVerdictSummarySchema", () => {
  const validSummary = {
    id: "v-1",
    workItemId: "wi-1",
    focus: "code",
    verdict: "pass" as const,
    isAdvisory: false,
    reviewedSha: "abc1234",
    actorId: "reviewer-1",
    summary: "All checks look good.",
    blockerCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  it("accepts a valid verdict summary", () => {
    expect(ReviewVerdictSummarySchema.parse(validSummary)).toEqual(validSummary);
  });

  it("rejects summary longer than MAX_VERDICT_SUMMARY_LENGTH", () => {
    const result = ReviewVerdictSummarySchema.safeParse({
      ...validSummary,
      summary: "x".repeat(MAX_VERDICT_SUMMARY_LENGTH + 1),
    });
    expect(result.success).toBe(false);
  });

  it("rejects negative blockerCount", () => {
    const result = ReviewVerdictSummarySchema.safeParse({
      ...validSummary,
      blockerCount: -1,
    });
    expect(result.success).toBe(false);
  });
});

describe("getLatestVerdictsByProject and board/inbox projections", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("returns {} immediately for empty workItemIds", async () => {
    const project = await seedProject({ key: "VEMPTY" });
    expect(await getLatestVerdictsByProject(env.DB, project.id, [])).toEqual({});
  });

  it("deduplicates latest per focus (tie-breaking by id DESC), orders required before advisory, counts blockers, normalizes/truncates summaries, and scopes by projectId", async () => {
    const projectA = await seedProject({ key: "VRDA" });
    const projectB = await seedProject({ key: "VRDB" });

    await insertWorkItem({ id: "wi-a1", projectId: projectA.id, itemKey: "VRDA-1" });
    await insertWorkItem({ id: "wi-a2", projectId: projectA.id, itemKey: "VRDA-2" });
    await insertWorkItem({ id: "wi-b1", projectId: projectB.id, itemKey: "VRDB-1" });

    // Older verdict for code focus on wi-a1
    await insertVerdict({
      id: "v-code-old",
      workItemId: "wi-a1",
      focus: "code",
      verdict: "block",
      reviewedSha: "sha-old-111",
      summary: "Older verdict",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    await insertFinding({
      id: "f-old-err",
      workItemId: "wi-a1",
      verdictId: "v-code-old",
      verdict: "changes_requested",
      severity: "error",
    });

    // Two verdicts at the exact same timestamp for code focus -> id DESC wins ("v-code-z" > "v-code-a")
    await insertVerdict({
      id: "v-code-a",
      workItemId: "wi-a1",
      focus: "code",
      verdict: "pass",
      reviewedSha: "sha-tie-a",
      summary: "Tie loser",
      createdAt: "2026-01-01T00:02:00.000Z",
    });
    await insertVerdict({
      id: "v-code-z",
      workItemId: "wi-a1",
      focus: "code",
      verdict: "block",
      reviewedSha: "sha-code-latest",
      summary: "  First line\n\tsecond   line\r\n  third  ",
      createdAt: "2026-01-01T00:02:00.000Z",
    });

    // Findings attached to v-code-z: 3 blockers + 2 non-blockers + 1 unlinked finding
    await insertFinding({
      id: "f-1-cr-info",
      workItemId: "wi-a1",
      verdictId: "v-code-z",
      verdict: "changes_requested",
      severity: "info",
    });
    await insertFinding({
      id: "f-2-comment-err",
      workItemId: "wi-a1",
      verdictId: "v-code-z",
      verdict: "comment",
      severity: "error",
    });
    await insertFinding({
      id: "f-3-approved-crit",
      workItemId: "wi-a1",
      verdictId: "v-code-z",
      verdict: "approved",
      severity: "critical",
    });
    await insertFinding({
      id: "f-4-comment-warn",
      workItemId: "wi-a1",
      verdictId: "v-code-z",
      verdict: "comment",
      severity: "warning",
    });
    await insertFinding({
      id: "f-5-approved-info",
      workItemId: "wi-a1",
      verdictId: "v-code-z",
      verdict: "approved",
      severity: "info",
    });
    await insertFinding({
      id: "f-6-unlinked",
      workItemId: "wi-a1",
      verdictId: null,
      verdict: "changes_requested",
      severity: "critical",
    });

    // Required focus alphabetically before "code" with a different SHA
    await insertVerdict({
      id: "v-arch",
      workItemId: "wi-a1",
      actorId: "reviewer-arch",
      focus: "architecture",
      isAdvisory: false,
      verdict: "pass",
      reviewedSha: "sha-arch-222",
      summary: `${"word ".repeat(60)}tail`,
      createdAt: "2026-01-01T00:01:30.000Z",
    });

    // Advisory focuses out of alphabetical order
    await insertVerdict({
      id: "v-style",
      workItemId: "wi-a1",
      focus: "style",
      isAdvisory: true,
      verdict: "error",
      reviewedSha: "sha-style-333",
      summary: "Style check timed out",
      createdAt: "2026-01-01T00:03:00.000Z",
    });
    await insertVerdict({
      id: "v-docs",
      workItemId: "wi-a1",
      focus: "docs",
      isAdvisory: true,
      verdict: "pass",
      reviewedSha: "sha-docs-444",
      summary: "Docs look good",
      createdAt: "2026-01-01T00:03:00.000Z",
    });

    // Verdict in projectB — must be excluded even when explicitly passed in workItemIds
    await insertVerdict({
      id: "v-b1",
      workItemId: "wi-b1",
      focus: "code",
      verdict: "pass",
      reviewedSha: "sha-b-999",
      summary: "Other project",
      createdAt: "2026-01-01T00:04:00.000Z",
    });

    const result = await getLatestVerdictsByProject(env.DB, projectA.id, [
      "wi-a1",
      "wi-a2",
      "wi-b1",
    ]);

    // wi-a2 has no verdicts and wi-b1 belongs to another project
    expect(Object.keys(result)).toEqual(["wi-a1"]);

    const summaries = result["wi-a1"] ?? [];
    expect(summaries.map((s) => `${s.isAdvisory ? "adv" : "req"}:${s.focus}`)).toEqual([
      "req:architecture",
      "req:code",
      "adv:docs",
      "adv:style",
    ]);

    const [arch, code, docs, style] = summaries;
    expect(arch?.reviewedSha).toBe("sha-arch-222");
    expect(arch?.actorId).toBe("reviewer-arch");
    expect(arch?.summary.length).toBeLessThanOrEqual(MAX_VERDICT_SUMMARY_LENGTH);
    expect(arch?.summary.endsWith("…")).toBe(true);
    expect(arch?.summary).toBe(`${`${"word ".repeat(60)}tail`.slice(0, 239).trimEnd()}…`);

    expect(code).toEqual({
      id: "v-code-z",
      workItemId: "wi-a1",
      focus: "code",
      verdict: "block",
      isAdvisory: false,
      reviewedSha: "sha-code-latest",
      actorId: "reviewer-1",
      summary: "First line second line third",
      blockerCount: 3,
      createdAt: "2026-01-01T00:02:00.000Z",
    });

    expect(docs?.reviewedSha).toBe("sha-docs-444");
    expect(style?.reviewedSha).toBe("sha-style-333");
    expect(style?.verdict).toBe("error");
    expect(style?.blockerCount).toBe(0);
  });

  it("chunks > 90 workItemIds and deduplicates consistently across chunk boundaries", async () => {
    const project = await seedProject({ key: "VCHNK" });
    const ids: string[] = [];
    for (let i = 0; i < 95; i += 1) {
      const id = `wi-vc-${String(i).padStart(3, "0")}`;
      ids.push(id);
      await insertWorkItem({
        id,
        projectId: project.id,
        itemKey: `VCHNK-${i + 1}`,
      });
      await insertVerdict({
        id: `v-vc-${String(i).padStart(3, "0")}`,
        workItemId: id,
        focus: "code",
        verdict: "pass",
        reviewedSha: `sha-${i}`,
        createdAt: "2026-01-01T00:01:00.000Z",
      });
    }

    const result = await getLatestVerdictsByProject(env.DB, project.id, ids);
    expect(Object.keys(result)).toHaveLength(95);
    expect(result["wi-vc-094"]?.[0]?.reviewedSha).toBe("sha-94");
  });

  it("exposes verdictsByWorkItemId from GET /board and scoped to inbox items on GET /inbox", async () => {
    const project = await seedProject({ key: "VAPI" });

    await insertWorkItem({
      id: "wi-gate",
      projectId: project.id,
      itemKey: "VAPI-1",
      status: "awaiting_human_approval",
    });
    await insertApprovalGate({ id: "gate-1", workItemId: "wi-gate", status: "pending" });
    await insertVerdict({
      id: "v-gate",
      workItemId: "wi-gate",
      focus: "security",
      verdict: "block",
      reviewedSha: "sha-gate",
      summary: "Missing auth check",
      createdAt: "2026-01-01T00:05:00.000Z",
    });
    await insertFinding({
      id: "f-gate",
      workItemId: "wi-gate",
      verdictId: "v-gate",
      verdict: "changes_requested",
      severity: "error",
    });

    await insertWorkItem({
      id: "wi-quar",
      projectId: project.id,
      itemKey: "VAPI-2",
      status: "quarantined",
    });
    await insertVerdict({
      id: "v-quar",
      workItemId: "wi-quar",
      focus: "code",
      verdict: "pass",
      reviewedSha: "sha-quar",
      summary: "Tests green before quarantine",
      createdAt: "2026-01-01T00:06:00.000Z",
    });

    await insertWorkItem({
      id: "wi-other",
      projectId: project.id,
      itemKey: "VAPI-3",
      status: "in_review",
    });
    await insertVerdict({
      id: "v-other",
      workItemId: "wi-other",
      focus: "code",
      verdict: "pass",
      reviewedSha: "sha-other",
      summary: "Not in inbox",
      createdAt: "2026-01-01T00:07:00.000Z",
    });

    const boardRes = await SELF.fetch(`https://example.com/api/v1/projects/${project.id}/board`);
    expect(boardRes.status).toBe(200);
    const board = await parseJsonResponse(
      boardRes,
      z.object({
        verdictsByWorkItemId: z.record(z.string(), z.array(ReviewVerdictSummarySchema)),
      })
    );
    expect(Object.keys(board.verdictsByWorkItemId).sort()).toEqual([
      "wi-gate",
      "wi-other",
      "wi-quar",
    ]);
    expect(board.verdictsByWorkItemId["wi-gate"]?.[0]?.blockerCount).toBe(1);

    const inboxRes = await SELF.fetch(`https://example.com/api/v1/projects/${project.id}/inbox`);
    expect(inboxRes.status).toBe(200);
    const inbox = await parseJsonResponse(
      inboxRes,
      z.object({
        verdictsByWorkItemId: z.record(z.string(), z.array(ReviewVerdictSummarySchema)),
      })
    );
    expect(Object.keys(inbox.verdictsByWorkItemId).sort()).toEqual(["wi-gate", "wi-quar"]);
    expect(inbox.verdictsByWorkItemId["wi-other"]).toBeUndefined();
    expect(inbox.verdictsByWorkItemId["wi-quar"]?.[0]?.summary).toBe(
      "Tests green before quarantine"
    );
  });
});
