import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ProjectTelemetrySchema, UsageReportResponseSchema } from "../src/domain/schemas";
import { generateUlid } from "../src/domain/ulid";
import { getProjectBoard, getWorkItemDetail } from "../src/services/work-items";
import { applyTestMigrations, parseJsonResponse, seedActor, seedProject } from "./helpers";

async function createReadyItem(
  project: { id: string; key: string },
  budget?: {
    maxAttempts?: number;
    maxFixRounds?: number;
    maxAgentTurns?: number;
    maxCostUsd?: number;
  }
) {
  const stub = env.PROJECT_COORDINATOR.getByName(project.id);
  return stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "feature",
    title: "Usage tracked item",
    specMarkdown: "Track builder and reviewer usage accurately.",
    acceptanceCriteria: ["Telemetry aggregates token and cost events"],
    status: "ready",
    budget,
    createdBy: "dev-human",
  });
}

describe("PROJZ-7 usage tracking, authorization, idempotency, and telemetry", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("enforces migration 0007 schema and unique (work_item_id, run_id) constraint", async () => {
    const project = await seedProject({ key: "MIG" });
    const item = await createReadyItem(project);
    const now = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO agent_usage_events (
        id, project_id, work_item_id, run_id, actor_id, role, runtime,
        model, review_focus, turns_delta, input_tokens, output_tokens,
        cached_tokens, cost_usd_delta, cost_source, source, created_at
      ) VALUES (?, ?, ?, 'run-unique-1', 'builder-1', 'builder_agent', 'codex', 'gpt-5', NULL, 3, 1000, 500, 200, 0.12, 'reported', 'daemon', ?)`
    )
      .bind(generateUlid(), project.id, item.id, now)
      .run();

    await expect(
      env.DB.prepare(
        `INSERT INTO agent_usage_events (
          id, project_id, work_item_id, run_id, actor_id, role, runtime,
          model, review_focus, turns_delta, input_tokens, output_tokens,
          cached_tokens, cost_usd_delta, cost_source, source, created_at
        ) VALUES (?, ?, ?, 'run-unique-1', 'builder-1', 'builder_agent', 'codex', 'gpt-5', NULL, 1, 100, 50, 0, 0.01, 'reported', 'daemon', ?)`
      )
        .bind(generateUlid(), project.id, item.id, now)
        .run()
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("enforces role and scope authorization on POST /api/v1/work-items/:id/usage", async () => {
    const project = await seedProject({ key: "AUTH" });
    const item = await createReadyItem(project);

    const builderOk = await seedActor({
      displayName: "Builder OK",
      role: "builder_agent",
      scopes: ["tasks:write"],
    });
    const builderMissing = await seedActor({
      displayName: "Builder ReadOnly",
      role: "builder_agent",
      scopes: ["tasks:read"],
    });
    const reviewerOk = await seedActor({
      displayName: "Reviewer OK",
      role: "reviewer_agent",
      scopes: ["reviews:write"],
    });
    const reviewerMissing = await seedActor({
      displayName: "Reviewer WrongScope",
      role: "reviewer_agent",
      scopes: ["tasks:write"],
    });
    const humanOk = await seedActor({
      displayName: "Human OK",
      role: "human",
      scopes: ["reviews:write"],
    });
    const humanMissing = await seedActor({
      displayName: "Human ReadOnly",
      role: "human",
      scopes: ["tasks:read"],
    });
    const triageOk = await seedActor({
      displayName: "Triage OK",
      role: "triage_agent",
      scopes: ["tasks:write"],
    });
    const triageMissing = await seedActor({
      displayName: "Triage ReadOnly",
      role: "triage_agent",
      scopes: ["tasks:read"],
    });
    const systemActor = await seedActor({
      displayName: "System",
      role: "system",
      scopes: ["*"],
    });

    const postUsage = (token: string, runId: string) =>
      SELF.fetch(`https://example.com/api/v1/work-items/${item.id}/usage`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          runId,
          runtime: "codex",
          turnsDelta: 1,
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 0,
          costUsdDelta: 0.05,
          costSource: "reported",
        }),
      });

    expect((await postUsage(builderOk.token, "r-builder-ok")).status).toBe(200);
    expect((await postUsage(builderMissing.token, "r-builder-no")).status).toBe(403);
    expect((await postUsage(reviewerOk.token, "r-reviewer-ok")).status).toBe(200);
    expect((await postUsage(reviewerMissing.token, "r-reviewer-no")).status).toBe(403);
    expect((await postUsage(humanOk.token, "r-human-ok")).status).toBe(200);
    expect((await postUsage(humanMissing.token, "r-human-no")).status).toBe(403);
    expect((await postUsage(triageOk.token, "r-triage-ok")).status).toBe(200);
    expect((await postUsage(triageMissing.token, "r-triage-no")).status).toBe(403);
    expect((await postUsage(systemActor.token, "r-system-no")).status).toBe(403);
  });

  it("deduplicates by (workItemId, runId) and accepts post-submit/post-verdict usage without fencingToken", async () => {
    const project = await seedProject({ key: "IDEM" });
    const builder = await seedActor({
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewer = await seedActor({
      displayName: "Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });

    const item = await createReadyItem(project, {
      maxAgentTurns: 50,
      maxCostUsd: 10,
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const lease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });
    await stub.submitForReview({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease.fencingToken,
      summary: "Ready for review",
    });

    // Post-submit builder usage succeeds with no fencingToken.
    const builderRes1 = await SELF.fetch(
      `https://example.com/api/v1/work-items/${item.id}/usage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${builder.token}`,
        },
        body: JSON.stringify({
          runId: "build-run-1",
          runtime: "codex",
          model: "gpt-5",
          turnsDelta: 4,
          inputTokens: 2000,
          outputTokens: 600,
          cachedTokens: 300,
          costUsdDelta: 0.25,
          costSource: "reported",
        }),
      }
    );
    expect(builderRes1.status).toBe(200);
    const parsed1 = await parseJsonResponse(builderRes1, UsageReportResponseSchema);
    expect(parsed1.deduplicated).toBe(false);
    expect(parsed1.turnsUsed).toBe(4);
    expect(parsed1.costUsdUsed).toBe(0.25);
    expect(parsed1.status).toBe("in_review");

    // Duplicate retry returns deduplicated: true without double-counting.
    const builderRes2 = await SELF.fetch(
      `https://example.com/api/v1/work-items/${item.id}/usage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${builder.token}`,
        },
        body: JSON.stringify({
          runId: "build-run-1",
          runtime: "codex",
          model: "gpt-5",
          turnsDelta: 4,
          inputTokens: 2000,
          outputTokens: 600,
          cachedTokens: 300,
          costUsdDelta: 0.25,
          costSource: "reported",
        }),
      }
    );
    expect(builderRes2.status).toBe(200);
    const parsed2 = await parseJsonResponse(builderRes2, UsageReportResponseSchema);
    expect(parsed2.deduplicated).toBe(true);
    expect(parsed2.id).toBe(parsed1.id);
    expect(parsed2.turnsUsed).toBe(4);
    expect(parsed2.costUsdUsed).toBe(0.25);

    // Record blocking verdict moving item to changes_requested, then report reviewer usage.
    const reviewLease = await stub.claimReview({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      focus: "code",
      reviewedSha: "abc1234",
    });
    await stub.submitReviewVerdict({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      focus: "code",
      verdict: "block",
      reviewedSha: "abc1234",
      summary: "Needs fix",
      reviewLeaseId: reviewLease.leaseId,
    });

    const reviewerRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${item.id}/usage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${reviewer.token}`,
        },
        body: JSON.stringify({
          runId: "review-run-1",
          runtime: "claude",
          model: "claude-sonnet",
          reviewFocus: "code",
          turnsDelta: 2,
          inputTokens: 1500,
          outputTokens: 400,
          cachedTokens: 100,
          costUsdDelta: 0.15,
          costSource: "estimated",
        }),
      }
    );
    expect(reviewerRes.status).toBe(200);
    const parsedRev = await parseJsonResponse(reviewerRes, UsageReportResponseSchema);
    expect(parsedRev.status).toBe("changes_requested");
    expect(parsedRev.turnsUsed).toBe(6);
    expect(parsedRev.costUsdUsed).toBe(0.4);
  });

  it("persists usage on terminal items without reopening or mutating counters", async () => {
    const project = await seedProject({ key: "TERM" });
    const builder = await seedActor({
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const doneItem = await createReadyItem(project);
    await stub.markMergedAndUnlock({
      workItemId: doneItem.id,
      prNumber: 1,
      mergedAt: new Date().toISOString(),
    });

    const canceledItem = await createReadyItem(project);
    await stub.updateWorkItem({
      workItemId: canceledItem.id,
      actorId: builder.actor.id,
      actorRole: builder.actor.role,
      status: "canceled",
    });

    for (const item of [doneItem, canceledItem]) {
      const res = await SELF.fetch(
        `https://example.com/api/v1/work-items/${item.id}/usage`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${builder.token}`,
          },
          body: JSON.stringify({
            runId: `term-run-${item.id}`,
            runtime: "codex",
            turnsDelta: 5,
            inputTokens: 900,
            outputTokens: 300,
            cachedTokens: 0,
            costUsdDelta: 0.3,
            costSource: "reported",
          }),
        }
      );
      expect(res.status).toBe(200);
      const parsed = await parseJsonResponse(res, UsageReportResponseSchema);
      expect(parsed.terminal).toBe(true);
      expect(parsed.status).toBe(item.id === doneItem.id ? "done" : "canceled");
      expect(parsed.turnsUsed).toBe(0);
      expect(parsed.costUsdUsed).toBe(0);

      const dbRow = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM agent_usage_events WHERE work_item_id = ?"
      )
        .bind(item.id)
        .first<{ cnt: number }>();
      expect(dbRow?.cnt).toBe(1);
    }
  });

  it("quarantines on combined builder + reviewer spend and clears active lease", async () => {
    const project = await seedProject({ key: "BUDG" });
    const builder = await seedActor({
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:write", "tasks:claim"],
    });
    const reviewer = await seedActor({
      displayName: "Reviewer",
      role: "reviewer_agent",
      scopes: ["reviews:write"],
    });

    const item = await createReadyItem(project, {
      maxAgentTurns: 5,
      maxCostUsd: 0.5,
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });

    const r1 = await stub.recordUsage({
      workItemId: item.id,
      actorId: builder.actor.id,
      actorRole: builder.actor.role,
      runId: "b-1",
      runtime: "codex",
      turnsDelta: 3,
      inputTokens: 500,
      outputTokens: 200,
      cachedTokens: 0,
      costUsdDelta: 0.3,
      costSource: "reported",
    });
    expect(r1.status).toBe("leased");
    expect(r1.budgetExceeded).toBe(false);

    const r2 = await stub.recordUsage({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      runId: "r-1",
      runtime: "claude",
      turnsDelta: 3,
      inputTokens: 400,
      outputTokens: 150,
      cachedTokens: 0,
      costUsdDelta: 0.25,
      costSource: "reported",
    });
    expect(r2.status).toBe("quarantined");
    expect(r2.budgetExceeded).toBe(true);
    expect(r2.turnsUsed).toBe(6);
    expect(r2.costUsdUsed).toBe(0.55);

    const d1Row = await env.DB.prepare(
      "SELECT status, active_lease_actor_id, lease_expires_at, turns_used, cost_usd_used FROM work_items WHERE id = ?"
    )
      .bind(item.id)
      .first<{
        status: string;
        active_lease_actor_id: string | null;
        lease_expires_at: string | null;
        turns_used: number;
        cost_usd_used: number;
      }>();
    expect(d1Row?.status).toBe("quarantined");
    expect(d1Row?.active_lease_actor_id).toBeNull();
    expect(d1Row?.lease_expires_at).toBeNull();
    expect(d1Row?.turns_used).toBe(6);
    expect(d1Row?.cost_usd_used).toBe(0.55);
  });

  it("writes checkpoint usage events (skipping 0/0) and aggregates telemetry with legacy checkpoint fallback", async () => {
    const project = await seedProject({ key: "TEL" });
    const builder = await seedActor({
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewer = await seedActor({
      displayName: "Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });

    const item = await createReadyItem(project, {
      maxAgentTurns: 100,
      maxCostUsd: 20,
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const lease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });

    // Empty 0/0 checkpoint should NOT insert a usage event.
    await stub.saveCheckpoint({
      workItemId: item.id,
      actorId: builder.actor.id,
      actorRole: builder.actor.role,
      fencingToken: lease.fencingToken,
      summary: "Progress note only",
      nextStep: "Keep working",
      turnsUsedDelta: 0,
      costUsdDelta: 0,
    });

    // Priced checkpoint inserts source='checkpoint', cost_source='reported'.
    await stub.saveCheckpoint({
      workItemId: item.id,
      actorId: builder.actor.id,
      actorRole: builder.actor.role,
      fencingToken: lease.fencingToken,
      summary: "Implemented step 1",
      nextStep: "Run tests",
      turnsUsedDelta: 2,
      costUsdDelta: 0.2,
    });

    // Unpriced checkpoint with turns > 0 inserts source='checkpoint', cost_source='unpriced'.
    await stub.saveCheckpoint({
      workItemId: item.id,
      actorId: builder.actor.id,
      actorRole: builder.actor.role,
      fencingToken: lease.fencingToken,
      summary: "Implemented step 2",
      nextStep: "Submit",
      turnsUsedDelta: 1,
      costUsdDelta: 0,
    });

    // Insert a legacy pre-0007 checkpoint row directly in D1 (no matching agent_usage_events row).
    await env.DB.prepare(
      `INSERT INTO agent_checkpoints (
        id, work_item_id, fencing_token, actor_id, summary, decisions_json,
        files_touched_json, git_branch, git_head_sha, next_step,
        turns_used_delta, cost_usd_delta, artifact_r2_key, created_at
      ) VALUES (?, ?, ?, ?, 'Legacy CP', '[]', '[]', NULL, NULL, 'Done', 3, 0.4, NULL, ?)`
    )
      .bind(generateUlid(), item.id, lease.fencingToken, builder.actor.id, new Date().toISOString())
      .run();

    // Daemon reviewer usage run (estimated).
    await stub.recordUsage({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      runId: "rev-tel-1",
      runtime: "claude",
      model: "claude-sonnet",
      turnsDelta: 4,
      inputTokens: 1200,
      outputTokens: 350,
      cachedTokens: 250,
      costUsdDelta: 0.3,
      costSource: "estimated",
    });

    const cpUsageRows = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM agent_usage_events WHERE work_item_id = ? AND source = 'checkpoint'"
    )
      .bind(item.id)
      .first<{ cnt: number }>();
    expect(cpUsageRows?.cnt).toBe(2);

    const telRes = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/telemetry`,
      {
        headers: { Authorization: `Bearer ${builder.token}` },
      }
    );
    expect(telRes.status).toBe(200);
    const telemetry = await parseJsonResponse(telRes, ProjectTelemetrySchema);

    expect(telemetry.totals.runCount).toBe(3);
    expect(telemetry.totals.inputTokens).toBe(1200);
    expect(telemetry.totals.outputTokens).toBe(350);
    expect(telemetry.totals.cachedTokens).toBe(250);
    expect(telemetry.totals.unpricedRunCount).toBe(1);
    expect(telemetry.totals.costSources).toEqual({
      reported: 1,
      estimated: 1,
      unpriced: 1,
    });

    const builderRole = telemetry.actorRoleBreakdown?.find((r) => r.role === "builder_agent");
    expect(builderRole?.checkpointsCount).toBe(4);
    expect(builderRole?.runCount).toBe(2);
    // 2 (priced cp) + 1 (unpriced cp) + 3 (legacy cp fallback) = 6, no double counting.
    expect(builderRole?.turnsUsed).toBe(6);
    expect(builderRole?.costUsdUsed).toBe(0.6);
    expect(builderRole?.unpricedRunCount).toBe(1);
    expect(builderRole?.costSources).toEqual({ reported: 1, estimated: 0, unpriced: 1 });

    const reviewerRole = telemetry.actorRoleBreakdown?.find((r) => r.role === "reviewer_agent");
    expect(reviewerRole?.runCount).toBe(1);
    expect(reviewerRole?.turnsUsed).toBe(4);
    expect(reviewerRole?.costUsdUsed).toBe(0.3);
    expect(reviewerRole?.inputTokens).toBe(1200);
    expect(reviewerRole?.outputTokens).toBe(350);
    expect(reviewerRole?.cachedTokens).toBe(250);
    expect(reviewerRole?.costSources).toEqual({ reported: 0, estimated: 1, unpriced: 0 });

    const itemUsage = telemetry.usageByWorkItemId[item.id];
    expect(itemUsage).toEqual({
      runCount: 3,
      turnsUsed: 7,
      inputTokens: 1200,
      outputTokens: 350,
      cachedTokens: 250,
      costUsdUsed: 0.5,
      unpricedRunCount: 1,
      costSources: { reported: 1, estimated: 1, unpriced: 1 },
    });
  });

  it("rejects unpriced reports with non-zero costUsdDelta", async () => {
    const project = await seedProject({ key: "VAL" });
    const builder = await seedActor({
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:write"],
    });
    const item = await createReadyItem(project);

    const res = await SELF.fetch(
      `https://example.com/api/v1/work-items/${item.id}/usage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${builder.token}`,
        },
        body: JSON.stringify({
          runId: "bad-unpriced",
          runtime: "codex",
          turnsDelta: 1,
          costUsdDelta: 0.1,
          costSource: "unpriced",
        }),
      }
    );
    expect(res.status).toBe(400);
    const body = await parseJsonResponse(
      res,
      z.object({ error: z.object({ code: z.string() }) })
    );
    expect(body.error.code).toBe("BAD_REQUEST");
  });

  it("persists effort end-to-end, emits enriched usage_recorded events, and exposes board/detail/model telemetry", async () => {
    const project = await seedProject({ key: "EFF" });
    const builder = await seedActor({
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewer = await seedActor({
      displayName: "Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });

    const itemA = await createReadyItem(project, {
      maxAgentTurns: 500,
      maxCostUsd: 100,
    });
    const itemB = await createReadyItem(project, {
      maxAgentTurns: 500,
      maxCostUsd: 100,
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const leaseA = await stub.claimTask({ workItemId: itemA.id, actorId: builder.actor.id });
    await stub.saveCheckpoint({
      workItemId: itemA.id,
      actorId: builder.actor.id,
      actorRole: builder.actor.role,
      fencingToken: leaseA.fencingToken,
      summary: "Checkpoint with null effort",
      nextStep: "Finish",
      turnsUsedDelta: 1,
      costUsdDelta: 0.05,
    });

    const postRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${itemA.id}/usage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${builder.token}`,
        },
        body: JSON.stringify({
          runId: "eff-run-a-1",
          runtime: "agy",
          model: "gemini-2.5-pro",
          effort: "high",
          turnsDelta: 4,
          inputTokens: 1000,
          outputTokens: 400,
          cachedTokens: 200,
          costUsdDelta: 0,
          costSource: "unpriced",
        }),
      }
    );
    expect(postRes.status).toBe(200);

    const cpEvent = await env.DB.prepare(
      "SELECT effort FROM agent_usage_events WHERE work_item_id = ? AND source = 'checkpoint' LIMIT 1"
    )
      .bind(itemA.id)
      .first<{ effort: string | null }>();
    expect(cpEvent?.effort).toBeNull();

    const daemonEvent = await env.DB.prepare(
      "SELECT model, effort, input_tokens, output_tokens, cached_tokens FROM agent_usage_events WHERE work_item_id = ? AND run_id = 'eff-run-a-1' LIMIT 1"
    )
      .bind(itemA.id)
      .first<{
        model: string | null;
        effort: string | null;
        input_tokens: number;
        output_tokens: number;
        cached_tokens: number;
      }>();
    expect(daemonEvent).toEqual({
      model: "gemini-2.5-pro",
      effort: "high",
      input_tokens: 1000,
      output_tokens: 400,
      cached_tokens: 200,
    });

    const recordedProjectEvent = await env.DB.prepare(
      "SELECT event_line, payload_json FROM project_events WHERE project_id = ? AND work_item_id = ? AND event_type = 'usage_recorded' ORDER BY seq DESC LIMIT 1"
    )
      .bind(project.id, itemA.id)
      .first<{ event_line: string; payload_json: string }>();
    expect(recordedProjectEvent?.event_line).toContain("model=gemini-2.5-pro");
    expect(recordedProjectEvent?.event_line).toContain("effort=high");
    expect(recordedProjectEvent?.event_line).toContain("tokens=1000/400/200");
    const parsedPayload = z
      .object({
        model: z.string().nullable(),
        effort: z.string().nullable(),
        inputTokens: z.number(),
        outputTokens: z.number(),
        cachedTokens: z.number(),
      })
      .parse(JSON.parse(recordedProjectEvent?.payload_json ?? "{}"));
    expect(parsedPayload).toEqual({
      model: "gemini-2.5-pro",
      effort: "high",
      inputTokens: 1000,
      outputTokens: 400,
      cachedTokens: 200,
    });

    await stub.recordUsage({
      workItemId: itemA.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      runId: "eff-run-a-2",
      runtime: "claude",
      model: "claude-sonnet-4",
      effort: "medium",
      turnsDelta: 2,
      inputTokens: 500,
      outputTokens: 100,
      cachedTokens: 50,
      costUsdDelta: 0.2,
      costSource: "reported",
    });

    await stub.recordUsage({
      workItemId: itemA.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      runId: "eff-run-a-3",
      runtime: "claude",
      model: "claude-sonnet-4",
      effort: "medium",
      turnsDelta: 1,
      inputTokens: 200,
      outputTokens: 50,
      cachedTokens: 0,
      costUsdDelta: 0.1,
      costSource: "estimated",
    });

    // Seed 50 more runs directly on itemB so total is 52 (>50) to verify exact summary vs 50-row cap.
    const statements = [];
    for (let i = 1; i <= 52; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
      const costSource = i % 2 === 0 ? "reported" : "unpriced";
      const costDelta = costSource === "reported" ? 0.01 : 0;
      statements.push(
        env.DB.prepare(
          `INSERT INTO agent_usage_events (
            id, project_id, work_item_id, run_id, actor_id, role, runtime,
            model, effort, review_focus, turns_delta, input_tokens, output_tokens,
            cached_tokens, cost_usd_delta, cost_source, source, created_at
          ) VALUES (?, ?, ?, ?, ?, 'builder_agent', 'codex', 'gpt-5', 'low', NULL, 1, 100, 20, 10, ?, ?, 'daemon', ?)`
        ).bind(
          `evt_${String(i).padStart(3, "0")}`,
          project.id,
          itemB.id,
          `bulk-run-${i}`,
          builder.actor.id,
          costDelta,
          costSource,
          ts
        )
      );
    }
    await env.DB.batch(statements);

    const detailB = await getWorkItemDetail(env.DB, itemB.id);
    expect(detailB.usageEvents).toHaveLength(50);
    expect(detailB.usageEvents[0]?.runId).toBe("bulk-run-52");
    expect(detailB.usageEvents[49]?.runId).toBe("bulk-run-3");
    expect(detailB.usageSummary).toEqual({
      runCount: 52,
      turnsUsed: 52,
      inputTokens: 5200,
      outputTokens: 1040,
      cachedTokens: 520,
      costUsdUsed: 0.26,
      unpricedRunCount: 26,
      costSources: { reported: 26, estimated: 0, unpriced: 26 },
    });

    const board = await getProjectBoard(env.DB, project.id);
    expect(board.usageByWorkItemId[itemA.id]).toEqual({
      runCount: 4,
      turnsUsed: 8,
      inputTokens: 1700,
      outputTokens: 550,
      cachedTokens: 250,
      costUsdUsed: 0.35,
      unpricedRunCount: 1,
      costSources: { reported: 2, estimated: 1, unpriced: 1 },
    });
    expect(board.usageByWorkItemId[itemB.id]).toEqual(detailB.usageSummary);

    const telRes = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/telemetry`,
      {
        headers: { Authorization: `Bearer ${builder.token}` },
      }
    );
    expect(telRes.status).toBe(200);
    const telemetry = await parseJsonResponse(telRes, ProjectTelemetrySchema);
    expect(telemetry.modelUsageBreakdown).toEqual([
      {
        runtime: "codex",
        model: "gpt-5",
        effort: "low",
        runCount: 52,
        turnsUsed: 52,
        inputTokens: 5200,
        outputTokens: 1040,
        cachedTokens: 520,
        costUsdUsed: 0.26,
        unpricedRunCount: 26,
        costSources: { reported: 26, estimated: 0, unpriced: 26 },
      },
      {
        runtime: "agy",
        model: "gemini-2.5-pro",
        effort: "high",
        runCount: 1,
        turnsUsed: 4,
        inputTokens: 1000,
        outputTokens: 400,
        cachedTokens: 200,
        costUsdUsed: 0,
        unpricedRunCount: 1,
        costSources: { reported: 0, estimated: 0, unpriced: 1 },
      },
      {
        runtime: "claude",
        model: "claude-sonnet-4",
        effort: "medium",
        runCount: 2,
        turnsUsed: 3,
        inputTokens: 700,
        outputTokens: 150,
        cachedTokens: 50,
        costUsdUsed: 0.3,
        unpricedRunCount: 0,
        costSources: { reported: 1, estimated: 1, unpriced: 0 },
      },
      {
        runtime: "mcp",
        model: null,
        effort: null,
        runCount: 1,
        turnsUsed: 1,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        costUsdUsed: 0.05,
        unpricedRunCount: 0,
        costSources: { reported: 1, estimated: 0, unpriced: 0 },
      },
    ]);

    expect(telemetry.modelsByWorkItemId[itemA.id]).toEqual([
      { runtime: "claude", model: "claude-sonnet-4", effort: "medium", runCount: 2 },
      { runtime: "agy", model: "gemini-2.5-pro", effort: "high", runCount: 1 },
      { runtime: "mcp", model: null, effort: null, runCount: 1 },
    ]);
    expect(telemetry.modelsByWorkItemId[itemB.id]).toEqual([
      { runtime: "codex", model: "gpt-5", effort: "low", runCount: 52 },
    ]);
  });
});
