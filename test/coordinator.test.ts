import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApprovalGateRowSchema, ReviewFindingRowSchema } from "../src/domain/schemas";
import { generateUlid } from "../src/domain/ulid";
import { WorkerServerToClientMessageSchema } from "../src/domain/worker-protocol";
import { D1_OUTBOX_DEAD_LETTER_RETENTION_MS, D1_OUTBOX_MAX_ATTEMPTS } from "../src/do/types";
import {
  addProjectRepository,
  getApprovalInbox,
  getProjectBoard,
  getProjectTelemetry,
  getWorkItemById,
  getWorkItemDetail,
  listBacklogTasks,
  listReadyTasks,
} from "../src/services/work-items";
import { applyTestMigrations, seedActor, seedProject } from "./helpers";

async function expectRpcReject(
  promise: Promise<unknown>,
  pattern: RegExp
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  if (caught instanceof Error) {
    expect(caught.message).toMatch(pattern);
  }
}

describe("ProjectCoordinatorDO", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("allocates sequential keys and enforces DAG cycle protection and merge unlocking", async () => {
    const project = await seedProject({ key: "CORE" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    expect(await stub.nextItemKey(project.key)).toBe("CORE-1");
    expect(await stub.nextItemKey(project.key)).toBe("CORE-2");

    const itemA = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Root task A",
      specMarkdown: "Build A",
      acceptanceCriteria: ["A works"],
      createdBy: "dev-human",
    });

    const itemB = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Root task B",
      specMarkdown: "Build B",
      acceptanceCriteria: ["B works"],
      createdBy: "dev-human",
    });

    const itemC = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Dependent task C",
      specMarkdown: "Build C after A and B",
      acceptanceCriteria: ["C works"],
      createdBy: "dev-human",
    });

    await expectRpcReject(stub.addDependency(itemA.id, itemA.id), /CYCLE_DETECTED/);

    const dep1 = await stub.addDependency(itemA.id, itemC.id);
    expect(dep1.added).toBe(true);
    expect(dep1.blockedStatus).toBe("blocked");

    const dep2 = await stub.addDependency(itemB.id, itemC.id);
    expect(dep2.added).toBe(true);
    expect(dep2.blockedStatus).toBe("blocked");

    await expectRpcReject(stub.addDependency(itemC.id, itemA.id), /CYCLE_DETECTED/);

    const mergeA = await stub.markMergedAndUnlock({
      workItemId: itemA.id,
      prNumber: 101,
      mergedAt: new Date().toISOString(),
    });
    expect(mergeA.unlockedWorkItemIds).toEqual([]);

    const snapCWhileWaiting = await stub.getLeaseSnapshot(itemC.id);
    expect(snapCWhileWaiting?.status).toBe("blocked");

    const mergeB = await stub.markMergedAndUnlock({
      workItemId: itemB.id,
      prNumber: 102,
      mergedAt: new Date().toISOString(),
    });
    expect(mergeB.unlockedWorkItemIds).toEqual([itemC.id]);

    const idempotentMergeB = await stub.markMergedAndUnlock({
      workItemId: itemB.id,
      prNumber: 102,
      mergedAt: new Date().toISOString(),
    });
    expect(idempotentMergeB.status).toBe("done");
    expect(idempotentMergeB.unlockedWorkItemIds).toEqual([]);

    const snapCAfterUnlock = await stub.getLeaseSnapshot(itemC.id);
    expect(snapCAfterUnlock?.status).toBe("ready");

    const depRemoved = await stub.removeDependency(itemB.id, itemC.id);
    expect(depRemoved.removed).toBe(true);
  });

  it("enforces fencing tokens, lease renewal cap, checkpoint budget quarantine, and alarm lease expiry", async () => {
    const project = await seedProject({
      key: "LEASE",
      defaultBudget: {
        maxAttempts: 2,
        maxFixRounds: 2,
        maxAgentTurns: 5,
        maxCostUsd: 2.0,
      },
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "bug",
      title: "Fix race condition",
      specMarkdown: "Reproduce and patch",
      acceptanceCriteria: ["Passes stress test"],
      budget: project.defaultBudget,
      createdBy: "dev-human",
    });

    const lease1 = await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-1",
      ttlSeconds: 600,
    });
    expect(lease1.fencingToken).toBe(1);
    expect(lease1.recommendedBranch).toBe("fix/lease-1");

    await expectRpcReject(
      stub.claimTask({ workItemId: item.id, actorId: "builder-2" }),
      /CONFLICT/
    );

    const renewed = await stub.renewLease({
      workItemId: item.id,
      actorId: "builder-1",
      fencingToken: 1,
      ttlSeconds: 99999,
    });
    const maxAllowedMs = Date.now() + 3600 * 1000 + 5000;
    expect(Date.parse(renewed.expiresAt)).toBeLessThanOrEqual(maxAllowedMs);

    await expectRpcReject(
      stub.saveCheckpoint({
        workItemId: item.id,
        actorId: "builder-1",
        fencingToken: 999,
        summary: "Bad token",
        nextStep: "Should reject",
      }),
      /STALE_FENCING_TOKEN/
    );

    const cp1 = await stub.saveCheckpoint({
      workItemId: item.id,
      actorId: "builder-1",
      fencingToken: 1,
      summary: "Identified lock ordering bug",
      decisions: ["Use transactionSync"],
      filesTouched: ["src/do/ProjectCoordinatorDO.ts"],
      gitBranch: lease1.recommendedBranch,
      gitHeadSha: "abc1234",
      nextStep: "Add unit test",
      turnsUsedDelta: 3,
      costUsdDelta: 0.5,
    });
    expect(cp1.status).toBe("in_progress");
    expect(cp1.budgetExceeded).toBe(false);

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 1000,
        item.id
      );
    });

    const alarmRan1 = await runDurableObjectAlarm(stub);
    expect(alarmRan1).toBe(true);

    const afterExpiry1 = await stub.getLeaseSnapshot(item.id);
    expect(afterExpiry1?.status).toBe("ready");
    expect(afterExpiry1?.attemptsUsed).toBe(1);
    expect(afterExpiry1?.activeLeaseActorId).toBeNull();

    const lease2 = await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-2",
    });
    expect(lease2.fencingToken).toBe(2);

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 1000,
        item.id
      );
    });

    const alarmRan2 = await runDurableObjectAlarm(stub);
    expect(alarmRan2).toBe(true);

    const afterExpiry2 = await stub.getLeaseSnapshot(item.id);
    expect(afterExpiry2?.status).toBe("quarantined");
    expect(afterExpiry2?.attemptsUsed).toBe(2);

    await expectRpcReject(
      stub.resetQuarantine({
        workItemId: item.id,
        actorId: "builder-2",
        actorRole: "builder_agent",
      }),
      /FORBIDDEN/
    );

    const resetResult = await stub.resetQuarantine({
      workItemId: item.id,
      actorId: "dev-human",
      actorRole: "human",
    });
    expect(resetResult.status).toBe("ready");

    const lease3 = await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-3",
    });
    const overTurnCp = await stub.saveCheckpoint({
      workItemId: item.id,
      actorId: "builder-3",
      fencingToken: lease3.fencingToken,
      summary: "Too many turns",
      nextStep: "Needs human review",
      turnsUsedDelta: 6,
      costUsdDelta: 0.2,
    });
    expect(overTurnCp.budgetExceeded).toBe(true);
    expect(overTurnCp.status).toBe("quarantined");
  });

  it("enforces trust boundary gates, actor separation, human decisions, and fix-round quarantine", async () => {
    const project = await seedProject({
      key: "SEC",
      defaultBudget: {
        maxAttempts: 3,
        maxFixRounds: 2,
        maxAgentTurns: 50,
        maxCostUsd: 10,
      },
      trustBoundaryGlobs: ["src/auth/**", "migrations/*.sql"],
    });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "control-plane",
      installationId: 42,
    });
    const builder = await seedActor({
      id: "builder-alpha",
      displayName: "Builder Alpha",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewer = await seedActor({
      id: "reviewer-beta",
      displayName: "Reviewer Beta",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Update auth middleware",
      specMarkdown: "Harden JWT checks",
      acceptanceCriteria: ["Verify RS256"],
      targetRepoId: repo.id,
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: "dev-human",
    });

    const lease1 = await stub.claimTask({
      workItemId: item.id,
      actorId: builder.actor.id,
    });

    const approvalPaused = await stub.requestHumanApproval({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease1.fencingToken,
      gateType: "production_action",
      reason: "Need confirmation to rotate signing keys",
    });
    expect(approvalPaused.status).toBe("awaiting_human_approval");

    const snapPaused = await stub.getLeaseSnapshot(item.id);
    expect(snapPaused?.attemptsUsed).toBe(0);
    expect(snapPaused?.activeLeaseActorId).toBeNull();

    await expectRpcReject(
      stub.decideApprovalGate({
        gateId: approvalPaused.gate.id,
        actorId: reviewer.actor.id,
        actorRole: "reviewer_agent",
        decision: "approved",
      }),
      /FORBIDDEN/
    );

    const approvedGate = await stub.decideApprovalGate({
      gateId: approvalPaused.gate.id,
      actorId: "dev-human",
      actorRole: "human",
      decision: "approved",
      decisionNote: "Proceed with staging check",
    });
    expect(approvedGate.status).toBe("in_review");

    const reviewLease1 = await stub.claimReview({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-round-1",
    });
    await expect(
      stub.recordReviewFinding({
        workItemId: item.id,
        actorId: reviewer.actor.id,
        actorRole: "reviewer_agent",
        verdict: "changes_requested",
        severity: "warning",
        body: "Needs PR link and trust boundary verification",
        reviewLeaseId: reviewLease1.leaseId,
      })
    ).resolves.toMatchObject({ status: "changes_requested", fixRoundsUsed: 1 });

    const lease2 = await stub.claimTask({
      workItemId: item.id,
      actorId: builder.actor.id,
    });

    const submitted = await stub.submitForReview({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease2.fencingToken,
      summary: "Hardened auth checks and opened PR",
      filesChanged: ["src/auth/cf-access.ts"],
      verificationR2Key: "artifacts/verif-1.json",
      pullRequest: {
        repoId: repo.id,
        prNumber: 77,
        prUrl: "https://github.com/acme/control-plane/pull/77",
        branchName: lease2.recommendedBranch,
        headSha: "deadbeef",
        ciStatus: "success",
      },
    });
    expect(submitted.status).toBe("awaiting_human_approval");
    expect(submitted.approvalGateId).not.toBeNull();
    expect(submitted.matchedTrustBoundaryFiles).toEqual(["src/auth/cf-access.ts"]);

    await expectRpcReject(
      stub.recordReviewFinding({
        workItemId: item.id,
        actorId: builder.actor.id,
        actorRole: "builder_agent",
        verdict: "approved",
        severity: "info",
        body: "Self-approving my code",
      }),
      /ACTOR_SEPARATION_VIOLATION/
    );

    const humanFinding = await stub.recordReviewFinding({
      workItemId: item.id,
      actorId: builder.actor.id,
      actorRole: "human",
      verdict: "comment",
      severity: "info",
      body: "Human override note",
    });
    expect(humanFinding.finding.actorId).toBe(builder.actor.id);

    const findingRound2 = await stub.recordReviewFinding({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: "reviewer_agent",
      verdict: "changes_requested",
      severity: "error",
      body: "Still missing negative expiry test",
    });
    expect(findingRound2.fixRoundsUsed).toBe(2);
    expect(findingRound2.status).toBe("quarantined");

    const overridden = await stub.resetQuarantine({
      workItemId: item.id,
      actorId: "dev-human",
      actorRole: "human",
      budgetOverride: { maxFixRounds: 4 },
    });
    expect(overridden.status).toBe("ready");
    expect(overridden.budget.maxFixRounds).toBe(4);

    const lease3 = await stub.claimTask({
      workItemId: item.id,
      actorId: builder.actor.id,
    });
    const blockedRes = await stub.declareBlocker({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease3.fencingToken,
      reason: "Waiting on external fixture",
    });
    expect(blockedRes.status).toBe("blocked");

    const webhookUnblocked = await stub.transitionFromWebhook({
      workItemId: item.id,
      toStatus: "ready",
      reason: "External fixture resolved",
    });
    expect(webhookUnblocked.status).toBe("ready");
  });

  it("enforces actorRole on UPDATE_STATUS, supersedes pending gates, and unlocks dependents on done", async () => {
    const project = await seedProject({ key: "GOV" });
    const human = await seedActor({
      id: "gov-human",
      displayName: "Governance Human",
      role: "human",
      scopes: ["tasks:read", "tasks:write", "approvals:decide"],
    });
    const builder = await seedActor({
      id: "gov-builder",
      displayName: "Governance Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "approvals:request"],
    });
    const reviewer = await seedActor({
      id: "gov-reviewer",
      displayName: "Governance Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "tasks:write", "reviews:write"],
    });
    const triage = await seedActor({
      id: "gov-triage",
      displayName: "Governance Triage",
      role: "triage_agent",
      scopes: ["tasks:read", "tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const patchStatus = (workItemId: string, token: string, status: string) =>
      SELF.fetch(`https://example.com/api/v1/work-items/${workItemId}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ status }),
      });

    // 1. in_review -> done restricted for non-human actors; human unlocks eligible dependents
    const blockerDone = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Blocker entering review",
      specMarkdown: "Ship feature",
      acceptanceCriteria: ["Done"],
      createdBy: human.actor.id,
    });
    const otherBlocker = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Still open blocker",
      specMarkdown: "Still open",
      acceptanceCriteria: ["Open"],
      createdBy: human.actor.id,
    });
    const childUnlocked = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Dependent unlocked",
      specMarkdown: "Unlocks when blockerDone -> done",
      acceptanceCriteria: ["Unlocked"],
      createdBy: human.actor.id,
    });
    const childStillBlocked = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Dependent still blocked",
      specMarkdown: "Waits on both blockers",
      acceptanceCriteria: ["Waits"],
      createdBy: human.actor.id,
    });

    await stub.addDependency(blockerDone.id, childUnlocked.id);
    await stub.addDependency(blockerDone.id, childStillBlocked.id);
    await stub.addDependency(otherBlocker.id, childStillBlocked.id);

    const lease1 = await stub.claimTask({ workItemId: blockerDone.id, actorId: builder.actor.id });
    await stub.submitForReview({
      workItemId: blockerDone.id,
      actorId: builder.actor.id,
      fencingToken: lease1.fencingToken,
      summary: "Ready for review",
      filesChanged: ["src/index.ts"],
    });

    for (const nonHuman of [builder, reviewer, triage]) {
      const res = await patchStatus(blockerDone.id, nonHuman.token, "done");
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FORBIDDEN");
    }

    const humanDoneRes = await patchStatus(blockerDone.id, human.token, "done");
    expect(humanDoneRes.status).toBe(200);
    expect((await stub.getLeaseSnapshot(blockerDone.id))?.status).toBe("done");
    expect((await stub.getLeaseSnapshot(childUnlocked.id))?.status).toBe("ready");
    expect((await stub.getLeaseSnapshot(childStillBlocked.id))?.status).toBe("blocked");

    const d1Unlocked = await env.DB.prepare("SELECT status FROM work_items WHERE id = ?")
      .bind(childUnlocked.id)
      .first<{ status: string }>();
    const d1StillBlocked = await env.DB.prepare("SELECT status FROM work_items WHERE id = ?")
      .bind(childStillBlocked.id)
      .first<{ status: string }>();
    expect(d1Unlocked?.status).toBe("ready");
    expect(d1StillBlocked?.status).toBe("blocked");

    // 2. awaiting_human_approval restricted for non-human actors; human exit supersedes pending gates
    const gatedItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Gated item",
      specMarkdown: "Touches trust boundary",
      acceptanceCriteria: ["Approved"],
      createdBy: human.actor.id,
    });
    const gateChild = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Gate dependent",
      specMarkdown: "Unlocks when gatedItem -> done",
      acceptanceCriteria: ["Unlocked"],
      createdBy: human.actor.id,
    });
    await stub.addDependency(gatedItem.id, gateChild.id);

    const lease2 = await stub.claimTask({ workItemId: gatedItem.id, actorId: builder.actor.id });
    const approval = await stub.requestHumanApproval({
      workItemId: gatedItem.id,
      actorId: builder.actor.id,
      fencingToken: lease2.fencingToken,
      gateType: "trust_boundary",
      reason: "Needs human approval",
    });
    expect(approval.status).toBe("awaiting_human_approval");

    for (const target of ["in_review", "changes_requested", "ready", "done", "quarantined", "canceled"]) {
      const res = await patchStatus(gatedItem.id, builder.token, target);
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FORBIDDEN");
    }

    const humanGateDone = await patchStatus(gatedItem.id, human.token, "done");
    expect(humanGateDone.status).toBe(200);
    expect((await stub.getLeaseSnapshot(gatedItem.id))?.status).toBe("done");
    expect((await stub.getLeaseSnapshot(gateChild.id))?.status).toBe("ready");

    const gateRow = await env.DB.prepare(
      "SELECT status, decided_by, decision_note, decided_at FROM approval_gates WHERE id = ?"
    )
      .bind(approval.gate.id)
      .first<{
        status: string;
        decided_by: string | null;
        decision_note: string | null;
        decided_at: string | null;
      }>();
    expect(gateRow?.status).toBe("rejected");
    expect(gateRow?.decided_by).toBe(human.actor.id);
    expect(gateRow?.decision_note).toContain("Superseded");
    expect(gateRow?.decided_at).toBeTruthy();

    // 3. quarantined exit restricted for non-human actors; system/human exit allowed
    const quarantinedItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Quarantined item",
      specMarkdown: "Locked after breach",
      acceptanceCriteria: ["Reset by human"],
      budget: { maxAttempts: 1 },
      createdBy: human.actor.id,
    });
    await stub.claimTask({
      workItemId: quarantinedItem.id,
      actorId: builder.actor.id,
    });
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 1000,
        quarantinedItem.id
      );
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.getLeaseSnapshot(quarantinedItem.id))?.status).toBe("quarantined");

    for (const nonHuman of [builder, reviewer, triage]) {
      for (const target of ["ready", "backlog", "canceled"]) {
        const res = await patchStatus(quarantinedItem.id, nonHuman.token, target);
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe("FORBIDDEN");
      }
    }

    const systemExit = await stub.updateWorkItem({
      workItemId: quarantinedItem.id,
      actorId: "system-ops",
      actorRole: "system",
      status: "ready",
    });
    expect(systemExit.status).toBe("ready");
  });

  it("queues failed D1 sync batches in d1_sync_outbox with FIFO ordering and exponential backoff", async () => {
    const project = await seedProject({ key: "OUTBOX" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Outbox sync resilience",
      specMarkdown: "Survive transient D1 failures",
      acceptanceCriteria: ["Replays in FIFO order"],
      createdBy: "dev-human",
    });
    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-outbox",
    });

    const originalBatch = await runInDurableObject(stub, async (instance) => {
      const doEnv = (instance as unknown as { env: Env }).env;
      const orig = doEnv.DB.batch.bind(doEnv.DB);
      (instance as unknown as { __origBatch?: typeof doEnv.DB.batch }).__origBatch = orig;
      doEnv.DB.batch = (async () => {
        throw new Error("D1 unavailable");
      }) as typeof doEnv.DB.batch;
      return true;
    });
    expect(originalBatch).toBe(true);

    try {
      const cp1Start = Date.now();
      const cp1 = await stub.saveCheckpoint({
        workItemId: item.id,
        actorId: "builder-outbox",
        fencingToken: lease.fencingToken,
        summary: "First checkpoint during outage",
        nextStep: "Retry later",
        turnsUsedDelta: 2,
        costUsdDelta: 0.25,
      });
      expect(cp1.status).toBe("in_progress");

      const snapAfterCp1 = await stub.getLeaseSnapshot(item.id);
      expect(snapAfterCp1?.status).toBe("in_progress");
      expect(snapAfterCp1?.turnsUsed).toBe(2);

      const rowsAfterCp1 = await runInDurableObject(stub, async (_instance, state) => {
        const tableRow = state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_sync_outbox'")
          .toArray();
        expect(tableRow.length).toBe(1);
        return state.storage.sql
          .exec(
            "SELECT id, attempts, last_error, next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC"
          )
          .toArray() as Array<{
          id: number;
          attempts: number;
          last_error: string | null;
          next_retry_at_ms: number;
        }>;
      });
      expect(rowsAfterCp1.length).toBeGreaterThanOrEqual(1);
      expect(rowsAfterCp1[0]?.attempts).toBe(1);
      expect(rowsAfterCp1[0]?.last_error).toContain("D1 unavailable");
      expect(rowsAfterCp1[0]?.next_retry_at_ms).toBeGreaterThan(cp1Start - 1000);

      await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as {
          env: Env;
          __origBatch?: Env["DB"]["batch"];
        };
        if (holder.__origBatch) {
          holder.env.DB.batch = holder.__origBatch;
        }
      });

      await stub.saveCheckpoint({
        workItemId: item.id,
        actorId: "builder-outbox",
        fencingToken: lease.fencingToken,
        summary: "Second checkpoint while row 1 pending",
        nextStep: "Stay queued behind row 1",
        turnsUsedDelta: 3,
        costUsdDelta: 0.5,
      });

      const rowsAfterCp2 = await runInDurableObject(stub, async (_instance, state) => {
        return state.storage.sql
          .exec(
            "SELECT id, attempts, last_error, next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC"
          )
          .toArray() as Array<{
          id: number;
          attempts: number;
          last_error: string | null;
          next_retry_at_ms: number;
        }>;
      });
      expect(rowsAfterCp2.length).toBeGreaterThan(rowsAfterCp1.length);

      const d1MidCheckpoints = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM agent_checkpoints WHERE work_item_id = ?"
      )
        .bind(item.id)
        .first<{ cnt: number }>();
      expect(d1MidCheckpoints?.cnt).toBe(0);

      const d1MidItem = await env.DB.prepare("SELECT turns_used FROM work_items WHERE id = ?")
        .bind(item.id)
        .first<{ turns_used: number }>();
      expect(d1MidItem?.turns_used).toBe(0);

      const retryTriggerMs = Date.now();
      await runInDurableObject(stub, async (instance, state) => {
        state.storage.sql.exec("UPDATE d1_sync_outbox SET next_retry_at_ms = ?", retryTriggerMs - 1000);
        const doEnv = (instance as unknown as { env: Env }).env;
        doEnv.DB.batch = (async () => {
          throw new Error("D1 still unavailable");
        }) as typeof doEnv.DB.batch;
      });

      await runDurableObjectAlarm(stub);

      const rowsAfterFailedRetry = await runInDurableObject(stub, async (_instance, state) => {
        return state.storage.sql
          .exec(
            "SELECT id, attempts, last_error, next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC"
          )
          .toArray() as Array<{
          id: number;
          attempts: number;
          last_error: string | null;
          next_retry_at_ms: number;
        }>;
      });
      expect(rowsAfterFailedRetry[0]?.attempts).toBe(2);
      expect(rowsAfterFailedRetry[0]?.last_error).toContain("D1 still unavailable");
      expect(rowsAfterFailedRetry[0]?.next_retry_at_ms).toBeGreaterThan(retryTriggerMs);

      await runInDurableObject(stub, async (instance, state) => {
        state.storage.sql.exec("UPDATE d1_sync_outbox SET next_retry_at_ms = ?", Date.now() - 1000);
        const holder = instance as unknown as {
          env: Env;
          __origBatch?: Env["DB"]["batch"];
        };
        if (holder.__origBatch) {
          holder.env.DB.batch = holder.__origBatch;
        }
      });

      await runDurableObjectAlarm(stub);

      const rowsAfterRecovery = await runInDurableObject(stub, async (_instance, state) => {
        return state.storage.sql.exec("SELECT id FROM d1_sync_outbox").toArray();
      });
      expect(rowsAfterRecovery.length).toBe(0);

      const finalDoSnap = await stub.getLeaseSnapshot(item.id);
      const finalD1Item = await env.DB.prepare(
        "SELECT status, turns_used, cost_usd_used FROM work_items WHERE id = ?"
      )
        .bind(item.id)
        .first<{ status: string; turns_used: number; cost_usd_used: number }>();
      expect(finalD1Item?.status).toBe(finalDoSnap?.status);
      expect(finalD1Item?.turns_used).toBe(finalDoSnap?.turnsUsed);
      expect(finalD1Item?.cost_usd_used).toBeCloseTo(finalDoSnap?.costUsdUsed ?? -1);

      const finalD1Checkpoints = await env.DB.prepare(
        "SELECT summary FROM agent_checkpoints WHERE work_item_id = ? ORDER BY created_at ASC, id ASC"
      )
        .bind(item.id)
        .all<{ summary: string }>();
      expect(finalD1Checkpoints.results.map((r) => r.summary)).toEqual([
        "First checkpoint during outage",
        "Second checkpoint while row 1 pending",
      ]);
    } finally {
      await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as {
          env: Env;
          __origBatch?: Env["DB"]["batch"];
        };
        if (holder.__origBatch) {
          holder.env.DB.batch = holder.__origBatch;
          delete holder.__origBatch;
        }
      });
    }
  });

  it("dead-letters malformed statements_json, flushes the trailing row, and still expires leases", async () => {
    const project = await seedProject({ key: "OBMAL" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "bug",
      title: "Outbox before flush",
      specMarkdown: "Malformed statements must not starve the alarm",
      acceptanceCriteria: ["Lease expires"],
      createdBy: "dev-human",
    });
    await stub.claimTask({ workItemId: item.id, actorId: "builder-obmal" });
    const createdAt = new Date().toISOString();
    const dueAt = Date.now() - 1_000;
    const futureAt = Date.now() + 120_000;
    const validStatements = JSON.stringify([
      {
        sql: "UPDATE work_items SET title = ? WHERE id = ?",
        params: ["flushed-after-malformed", item.id],
      },
    ]);

    await runInDurableObject(stub, async (instance, state) => {
      const insert = (statementsJson: string, nextRetryAtMs: number, attempts: number) => {
        state.storage.sql.exec(
          `INSERT INTO d1_sync_outbox (
            work_item_id, statements_json, broadcast_json, attempts,
            next_retry_at_ms, last_error, created_at
          ) VALUES (?, ?, NULL, ?, ?, NULL, ?)`,
          item.id,
          statementsJson,
          attempts,
          nextRetryAtMs,
          createdAt
        );
      };
      insert("not-json", dueAt, 2);
      insert('[{"sql":"SELECT 1"}]', dueAt, 4);
      insert(validStatements, dueAt, 0);
      insert(JSON.stringify([{ sql: "SELECT 1", params: [] }]), futureAt, 0);
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 1_000,
        item.id
      );
      const setAlarmSpy = vi.spyOn(state.storage, "setAlarm");
      try {
        await instance.alarm();
        expect(setAlarmSpy).toHaveBeenCalled();
      } finally {
        setAlarmSpy.mockRestore();
      }

      const deadLetters = state.storage.sql
        .exec(
          `SELECT original_outbox_id, reason, attempts, last_error, statements_json
           FROM d1_sync_outbox_dead_letter
           ORDER BY original_outbox_id ASC`
        )
        .toArray()
        .map((row) =>
          z
            .object({
              original_outbox_id: z.number().int(),
              reason: z.string(),
              attempts: z.number().int(),
              last_error: z.string(),
              statements_json: z.string(),
            })
            .parse(row)
        );
      expect(deadLetters).toHaveLength(2);
      expect(deadLetters[0]).toMatchObject({
        reason: "malformed_statements_json",
        attempts: 3,
        statements_json: "not-json",
      });
      expect(deadLetters[0]?.last_error).toContain("Invalid JSON stored in d1_sync_outbox.statements_json");
      expect(deadLetters[1]).toMatchObject({
        reason: "malformed_statements_json",
        attempts: 5,
        statements_json: '[{"sql":"SELECT 1"}]',
      });
      expect(deadLetters[1]?.last_error).toContain(
        "Invalid schema stored in d1_sync_outbox.statements_json"
      );

      const remaining = state.storage.sql
        .exec("SELECT statements_json FROM d1_sync_outbox ORDER BY id ASC")
        .toArray()
        .map((row) => z.object({ statements_json: z.string() }).parse(row).statements_json);
      expect(remaining).not.toContain("not-json");
      expect(remaining).not.toContain('[{"sql":"SELECT 1"}]');
      expect(remaining).toContain(JSON.stringify([{ sql: "SELECT 1", params: [] }]));
    });

    const snap = await stub.getLeaseSnapshot(item.id);
    expect(snap?.status).toBe("ready");
    expect(snap?.activeLeaseActorId).toBeNull();
    const title = await env.DB.prepare("SELECT title FROM work_items WHERE id = ?")
      .bind(item.id)
      .first<{ title: string }>();
    expect(title?.title).toBe("flushed-after-malformed");
  });

  it("executes D1 once for malformed broadcast_json and still flushes the trailing row", async () => {
    const project = await seedProject({ key: "OBCST" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "bug",
      title: "Broadcast before flush",
      specMarkdown: "Bad broadcast must not roll back D1",
      acceptanceCriteria: ["Trailing row flushes"],
      createdBy: "dev-human",
    });
    const createdAt = new Date().toISOString();
    const dueAt = Date.now() - 1_000;
    const statementsFor = (title: string) =>
      JSON.stringify([
        {
          sql: "UPDATE work_items SET title = ? WHERE id = ?",
          params: [title, item.id],
        },
      ]);
    const executed: string[] = [];

    await runInDurableObject(stub, async (instance, state) => {
      const insert = (statementsJson: string, broadcastJson: string | null) => {
        state.storage.sql.exec(
          `INSERT INTO d1_sync_outbox (
            work_item_id, statements_json, broadcast_json, attempts,
            next_retry_at_ms, last_error, created_at
          ) VALUES (?, ?, ?, 0, ?, NULL, ?)`,
          item.id,
          statementsJson,
          broadcastJson,
          dueAt,
          createdAt
        );
      };
      insert(statementsFor("title-bad-json"), "{");
      insert(statementsFor("title-bad-shape"), "[]");
      insert(statementsFor("title-trailing"), JSON.stringify({ kind: "ok" }));

      const db = (instance as unknown as { env: Env }).env.DB;
      const origPrepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, "prepare").mockImplementation((query: string) => {
        const stmt = origPrepare(query);
        const origBind = stmt.bind.bind(stmt);
        const wrappedBind: typeof stmt.bind = (...params) => {
          const bound = origBind(...params);
          const origRun = bound.run.bind(bound);
          const wrappedRun: typeof bound.run = async () => {
            executed.push(query);
            return origRun();
          };
          bound.run = wrappedRun;
          return bound;
        };
        stmt.bind = wrappedBind;
        return stmt;
      });
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await instance.alarm();
        const events = consoleErrorSpy.mock.calls.flatMap((call) => {
          const raw = call[0];
          if (typeof raw !== "string") {
            return [];
          }
          const parsed = z.object({ event: z.string() }).safeParse(JSON.parse(raw));
          return parsed.success ? [parsed.data.event] : [];
        });
        expect(events.filter((event) => event === "d1_outbox_broadcast_malformed")).toHaveLength(2);
      } finally {
        prepareSpy.mockRestore();
        consoleErrorSpy.mockRestore();
      }

      const deadLetters = state.storage.sql
        .exec(
          `SELECT reason, attempts, last_error
           FROM d1_sync_outbox_dead_letter
           ORDER BY id ASC`
        )
        .toArray()
        .map((row) =>
          z
            .object({
              reason: z.string(),
              attempts: z.number().int(),
              last_error: z.string(),
            })
            .parse(row)
        );
      expect(deadLetters.map((row) => row.reason)).toEqual([
        "malformed_broadcast_json",
        "malformed_broadcast_json",
      ]);
      expect(deadLetters.map((row) => row.attempts)).toEqual([1, 1]);
      expect(deadLetters[0]?.last_error).toContain(
        "Invalid JSON stored in d1_sync_outbox.broadcast_json"
      );
      expect(deadLetters[1]?.last_error).toContain(
        "Invalid schema stored in d1_sync_outbox.broadcast_json"
      );
      expect(
        state.storage.sql.exec("SELECT id FROM d1_sync_outbox").toArray()
      ).toHaveLength(0);
    });

    expect(executed.filter((sql) => sql.includes("UPDATE work_items SET title"))).toHaveLength(3);
    const title = await env.DB.prepare("SELECT title FROM work_items WHERE id = ?")
      .bind(item.id)
      .first<{ title: string }>();
    expect(title?.title).toBe("title-trailing");
  });

  it("backs off below D1_OUTBOX_MAX_ATTEMPTS and dead-letters at the cap without blocking trailing rows", async () => {
    const project = await seedProject({ key: "OBMAX" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "bug",
      title: "Before max attempts",
      specMarkdown: "Cap permanent D1 failures",
      acceptanceCriteria: ["FIFO until the cap"],
      createdBy: "dev-human",
    });
    const createdAt = new Date().toISOString();
    const dueAt = Date.now() - 1_000;
    const failingSql = "UPDATE work_items SET title = 'should-not-apply' WHERE id = ? -- FAIL_FOREVER";
    const trailingSql = "UPDATE work_items SET title = ? WHERE id = ?";

    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO d1_sync_outbox (
          work_item_id, statements_json, broadcast_json, attempts,
          next_retry_at_ms, last_error, created_at
        ) VALUES (?, ?, NULL, ?, ?, NULL, ?)`,
        item.id,
        JSON.stringify([{ sql: failingSql, params: [item.id] }]),
        D1_OUTBOX_MAX_ATTEMPTS - 2,
        dueAt,
        createdAt
      );
      state.storage.sql.exec(
        `INSERT INTO d1_sync_outbox (
          work_item_id, statements_json, broadcast_json, attempts,
          next_retry_at_ms, last_error, created_at
        ) VALUES (?, ?, NULL, 0, ?, NULL, ?)`,
        item.id,
        JSON.stringify([{ sql: trailingSql, params: ["unblocked-after-cap", item.id] }]),
        dueAt,
        createdAt
      );

      const db = (instance as unknown as { env: Env }).env.DB;
      const origPrepare = db.prepare.bind(db);
      const prepareSpy = vi.spyOn(db, "prepare").mockImplementation((query: string) => {
        const stmt = origPrepare(query);
        if (!query.includes("FAIL_FOREVER")) {
          return stmt;
        }
        const origBind = stmt.bind.bind(stmt);
        const wrappedBind: typeof stmt.bind = (...params) => {
          const bound = origBind(...params);
          bound.run = (async () => {
            throw new Error("permanent sql failure");
          }) as typeof bound.run;
          return bound;
        };
        stmt.bind = wrappedBind;
        return stmt;
      });
      try {
        await instance.alarm();
        const afterBackoff = state.storage.sql
          .exec(
            "SELECT id, attempts, last_error, next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC"
          )
          .toArray()
          .map((row) =>
            z
              .object({
                id: z.number().int(),
                attempts: z.number().int(),
                last_error: z.string().nullable(),
                next_retry_at_ms: z.number(),
              })
              .parse(row)
          );
        expect(afterBackoff).toHaveLength(2);
        expect(afterBackoff[0]?.attempts).toBe(D1_OUTBOX_MAX_ATTEMPTS - 1);
        expect(afterBackoff[0]?.last_error).toContain("permanent sql failure");
        expect(afterBackoff[0]?.next_retry_at_ms).toBeGreaterThan(Date.now() - 1_000);
        expect(afterBackoff[1]?.attempts).toBe(0);

        const headId = afterBackoff[0]?.id;
        state.storage.sql.exec(
          "UPDATE d1_sync_outbox SET attempts = ?, next_retry_at_ms = ? WHERE id = ?",
          D1_OUTBOX_MAX_ATTEMPTS - 1,
          Date.now() - 1_000,
          headId
        );
        await instance.alarm();

        const deadLetters = state.storage.sql
          .exec(
            "SELECT reason, attempts, last_error FROM d1_sync_outbox_dead_letter ORDER BY id ASC"
          )
          .toArray()
          .map((row) =>
            z
              .object({
                reason: z.string(),
                attempts: z.number().int(),
                last_error: z.string(),
              })
              .parse(row)
          );
        expect(deadLetters).toEqual([
          {
            reason: "max_attempts_exceeded",
            attempts: D1_OUTBOX_MAX_ATTEMPTS,
            last_error: "permanent sql failure",
          },
        ]);
        expect(state.storage.sql.exec("SELECT id FROM d1_sync_outbox").toArray()).toHaveLength(0);
      } finally {
        prepareSpy.mockRestore();
      }
    });

    const title = await env.DB.prepare("SELECT title FROM work_items WHERE id = ?")
      .bind(item.id)
      .first<{ title: string }>();
    expect(title?.title).toBe("unblocked-after-cap");
  });

  it("isolates schema-invalid outbox rows and continues the alarm when flush throws", async () => {
    const project = await seedProject({ key: "OBROW" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "bug",
      title: "Schema invalid row",
      specMarkdown: "Invalid rows are isolated",
      acceptanceCriteria: ["Alarm continues"],
      createdBy: "dev-human",
    });
    const createdAt = "2020-01-01T00:00:00.000Z";

    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO d1_sync_outbox (
          work_item_id, statements_json, broadcast_json, attempts,
          next_retry_at_ms, last_error, created_at
        ) VALUES (?, '[]', NULL, 'nope', ?, NULL, ?)`,
        item.id,
        Date.now() - 1_000,
        createdAt
      );
      state.storage.sql.exec(
        `INSERT INTO d1_sync_outbox (
          work_item_id, statements_json, broadcast_json, attempts,
          next_retry_at_ms, last_error, created_at
        ) VALUES (?, ?, NULL, 0, ?, NULL, ?)`,
        item.id,
        JSON.stringify([
          {
            sql: "UPDATE work_items SET title = ? WHERE id = ?",
            params: ["after-invalid-row", item.id],
          },
        ]),
        Date.now() - 1_000,
        createdAt
      );
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await instance.alarm();
        const deadLetters = state.storage.sql
          .exec(
            `SELECT reason, attempts, statements_json, created_at, last_error
             FROM d1_sync_outbox_dead_letter ORDER BY id ASC`
          )
          .toArray()
          .map((row) =>
            z
              .object({
                reason: z.string(),
                attempts: z.number().int(),
                statements_json: z.string(),
                created_at: z.string(),
                last_error: z.string(),
              })
              .parse(row)
          );
        expect(deadLetters).toEqual([
          {
            reason: "malformed_outbox_row",
            attempts: 1,
            statements_json: "[]",
            created_at: createdAt,
            last_error: expect.any(String),
          },
        ]);
        expect(deadLetters[0]?.last_error.length).toBeGreaterThan(0);
        expect(state.storage.sql.exec("SELECT id FROM d1_sync_outbox").toArray()).toHaveLength(0);
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });

    expect(
      (await env.DB.prepare("SELECT title FROM work_items WHERE id = ?").bind(item.id).first<{
        title: string;
      }>())?.title
    ).toBe("after-invalid-row");

    await stub.claimTask({ workItemId: item.id, actorId: "builder-obrow-2" });
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 1_000,
        item.id
      );
      state.storage.sql.exec(
        `INSERT INTO d1_sync_outbox (
          work_item_id, statements_json, broadcast_json, attempts,
          next_retry_at_ms, last_error, created_at
        ) VALUES (?, '[]', NULL, 0, ?, NULL, ?)`,
        item.id,
        Date.now() + 60_000,
        createdAt
      );
      let thrown = false;
      const origExec = state.storage.sql.exec.bind(state.storage.sql);
      const execSpy = vi.spyOn(state.storage.sql, "exec").mockImplementation((query, ...args) => {
        if (!thrown && query.includes("SELECT * FROM d1_sync_outbox")) {
          thrown = true;
          throw new Error("outbox read exploded");
        }
        return origExec(query, ...args);
      });
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const setAlarmSpy = vi.spyOn(state.storage, "setAlarm");
      try {
        await expect(instance.alarm()).resolves.toBeUndefined();
        const logged = consoleErrorSpy.mock.calls
          .map((call) => call[0])
          .filter((raw): raw is string => typeof raw === "string")
          .map((raw) => z.object({ event: z.string(), error: z.object({ message: z.string() }) }).parse(JSON.parse(raw)));
        const flushFailure = logged.find((entry) => entry.event === "do_alarm_outbox_flush_failed");
        expect(flushFailure?.error.message).toContain("outbox read exploded");
        expect(setAlarmSpy).toHaveBeenCalled();
      } finally {
        execSpy.mockRestore();
        consoleErrorSpy.mockRestore();
        setAlarmSpy.mockRestore();
      }
    });

    const snap = await stub.getLeaseSnapshot(item.id);
    expect(snap?.status).toBe("ready");
    expect(snap?.activeLeaseActorId).toBeNull();
  });

  it("prunes d1_sync_outbox_dead_letter rows older than D1_OUTBOX_DEAD_LETTER_RETENTION_MS", async () => {
    const project = await seedProject({ key: "OBRET" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Retention host",
      specMarkdown: "Give the DO a project id",
      acceptanceCriteria: ["Old dead letters expire"],
      createdBy: "dev-human",
    });
    const nowMs = Date.now();
    const oldIso = new Date(nowMs - D1_OUTBOX_DEAD_LETTER_RETENTION_MS - 86_400_000).toISOString();
    const recentIso = new Date(nowMs - 86_400_000).toISOString();

    await runInDurableObject(stub, async (_instance, state) => {
      const insert = (originalId: number, deadLetteredAt: string) => {
        state.storage.sql.exec(
          `INSERT INTO d1_sync_outbox_dead_letter (
            original_outbox_id, work_item_id, statements_json, broadcast_json,
            attempts, reason, last_error, created_at, dead_lettered_at
          ) VALUES (?, NULL, '[]', NULL, 1, 'malformed_statements_json', 'err', ?, ?)`,
          originalId,
          deadLetteredAt,
          deadLetteredAt
        );
      };
      insert(11, oldIso);
      insert(22, recentIso);
      await state.storage.delete("last_retention_sweep_at");
      await state.storage.setAlarm(nowMs + 10_000);
    });

    await runDurableObjectAlarm(stub);

    await runInDurableObject(stub, async (_instance, state) => {
      const remaining = state.storage.sql
        .exec("SELECT original_outbox_id FROM d1_sync_outbox_dead_letter ORDER BY original_outbox_id ASC")
        .toArray()
        .map((row) => z.object({ original_outbox_id: z.number().int() }).parse(row).original_outbox_id);
      expect(remaining).toEqual([22]);
    });
  });

  it("leaves approval_gates pending in D1 when decideApprovalGate fails inside the DO", async () => {
    const project = await seedProject({ key: "GATE" });
    const human = await seedActor({
      id: "gate-human",
      displayName: "Gate Human",
      role: "human",
      scopes: ["tasks:read", "approvals:decide"],
    });
    const builder = await seedActor({
      id: "gate-builder",
      displayName: "Gate Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "approvals:request"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Approval gate rollback",
      specMarkdown: "Do not persist decision if DO fails",
      acceptanceCriteria: ["Gate stays pending"],
      createdBy: human.actor.id,
    });
    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: builder.actor.id,
    });
    const approval = await stub.requestHumanApproval({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease.fencingToken,
      gateType: "production_action",
      reason: "Confirm deployment",
    });

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("DELETE FROM work_item_state WHERE work_item_id = ?", item.id);
    });

    await expectRpcReject(
      stub.decideApprovalGate({
        gateId: approval.gate.id,
        actorId: human.actor.id,
        actorRole: "human",
        decision: "approved",
      }),
      /NOT_FOUND/
    );

    const gateRow = await env.DB.prepare(
      "SELECT status, decided_by, decided_at FROM approval_gates WHERE id = ?"
    )
      .bind(approval.gate.id)
      .first<{
        status: string;
        decided_by: string | null;
        decided_at: string | null;
      }>();
    expect(gateRow?.status).toBe("pending");
    expect(gateRow?.decided_by).toBeNull();
    expect(gateRow?.decided_at).toBeNull();
  });

  it("persists project_events to D1 before broadcasting to viewer WebSockets", async () => {
    const project = await seedProject({ key: "EVTORDER" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Event ordering normal path",
      specMarkdown: "D1 before WS",
      acceptanceCriteria: ["Inserted before send"],
      createdBy: "dev-human",
    });

    const trace: string[] = [];
    const sentSeqs: number[] = [];

    await runInDurableObject(stub, async (instance, state) => {
      const holder = instance as unknown as {
        env: Env;
        __origPrepare?: Env["DB"]["prepare"];
        __origGetWebSockets?: DurableObjectState["getWebSockets"];
      };
      const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
      const origGetWebSockets = state.getWebSockets.bind(state);
      holder.__origPrepare = origPrepare;
      holder.__origGetWebSockets = origGetWebSockets;

      const fakeSocket = {
        send(raw: string) {
          const parsed = JSON.parse(raw) as { seq?: number };
          if (typeof parsed.seq === "number") {
            sentSeqs.push(parsed.seq);
            trace.push(`ws_send:${parsed.seq}`);
          }
        },
      } as unknown as WebSocket;

      state.getWebSockets = ((tag?: string) => {
        if (tag === "viewer") {
          return [fakeSocket];
        }
        return origGetWebSockets(tag);
      }) as DurableObjectState["getWebSockets"];

      holder.env.DB.prepare = ((query: string) => {
        const stmt = origPrepare(query);
        if (!(query.includes("INSERT") && query.includes("project_events"))) {
          return stmt;
        }
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = origBind(...values);
          const origRun = bound.run.bind(bound);
          const seq = typeof values[1] === "number" ? values[1] : -1;
          bound.run = (async () => {
            trace.push(`d1_start:${seq}`);
            const res = await origRun();
            trace.push(`d1_done:${seq}`);
            return res;
          }) as typeof bound.run;
          return bound;
        };
        return stmt;
      }) as Env["DB"]["prepare"];
    });

    try {
      await stub.claimTask({
        workItemId: item.id,
        actorId: "builder-evt",
      });

      expect(sentSeqs.length).toBeGreaterThanOrEqual(1);
      const seq = sentSeqs[0] as number;
      const d1DoneIdx = trace.indexOf(`d1_done:${seq}`);
      const wsSendIdx = trace.indexOf(`ws_send:${seq}`);
      expect(d1DoneIdx).toBeGreaterThanOrEqual(0);
      expect(wsSendIdx).toBeGreaterThan(d1DoneIdx);

      const d1Event = await env.DB.prepare(
        "SELECT seq, event_type FROM project_events WHERE project_id = ? AND seq = ?"
      )
        .bind(project.id, seq)
        .first<{ seq: number; event_type: string }>();
      expect(d1Event?.seq).toBe(seq);
    } finally {
      await runInDurableObject(stub, async (instance, state) => {
        const holder = instance as unknown as {
          env: Env;
          __origPrepare?: Env["DB"]["prepare"];
          __origGetWebSockets?: DurableObjectState["getWebSockets"];
        };
        if (holder.__origPrepare) {
          holder.env.DB.prepare = holder.__origPrepare;
          delete holder.__origPrepare;
        }
        if (holder.__origGetWebSockets) {
          state.getWebSockets = holder.__origGetWebSockets;
          delete holder.__origGetWebSockets;
        }
      });
    }
  });

  it("defers viewer WebSocket broadcast via outbox broadcast_json until project_events insert succeeds", async () => {
    const project = await seedProject({ key: "EVTFAIL" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Event ordering failure path",
      specMarkdown: "Queue broadcast_json until D1 recovers",
      acceptanceCriteria: ["No broadcast before D1 commit"],
      createdBy: "dev-human",
    });
    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-evt-fail",
    });

    const sentMessages: Array<{ seq?: number; kind?: string }> = [];

    await runInDurableObject(stub, async (instance, state) => {
      const holder = instance as unknown as {
        env: Env;
        __origPrepare?: Env["DB"]["prepare"];
        __origGetWebSockets?: DurableObjectState["getWebSockets"];
      };
      const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
      const origGetWebSockets = state.getWebSockets.bind(state);
      holder.__origPrepare = origPrepare;
      holder.__origGetWebSockets = origGetWebSockets;

      const fakeSocket = {
        send(raw: string) {
          sentMessages.push(JSON.parse(raw) as { seq?: number; kind?: string });
        },
      } as unknown as WebSocket;

      state.getWebSockets = ((tag?: string) => {
        if (tag === "viewer") {
          return [fakeSocket];
        }
        return origGetWebSockets(tag);
      }) as DurableObjectState["getWebSockets"];

      holder.env.DB.prepare = ((query: string) => {
        const stmt = origPrepare(query);
        if (!(query.includes("INSERT") && query.includes("project_events"))) {
          return stmt;
        }
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = origBind(...values);
          bound.run = async () => {
            throw new Error("D1 events unavailable");
          };
          return bound;
        };
        return stmt;
      }) as Env["DB"]["prepare"];
    });

    try {
      await stub.renewLease({
        workItemId: item.id,
        actorId: "builder-evt-fail",
        fencingToken: lease.fencingToken,
        ttlSeconds: 600,
      });

      expect(sentMessages).toEqual([]);

      const outboxRows = await runInDurableObject(stub, async (_instance, state) => {
        const tableRow = state.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_sync_outbox'")
          .toArray();
        expect(tableRow.length).toBe(1);
        return state.storage.sql
          .exec("SELECT id, broadcast_json FROM d1_sync_outbox WHERE broadcast_json IS NOT NULL")
          .toArray() as Array<{ id: number; broadcast_json: string }>;
      });
      expect(outboxRows.length).toBeGreaterThanOrEqual(1);
      const queuedPayload = JSON.parse(outboxRows[0]?.broadcast_json ?? "{}") as {
        seq?: number;
        kind?: string;
      };
      expect(queuedPayload.kind).toBe("lease_renewed");
      expect(typeof queuedPayload.seq).toBe("number");

      await runInDurableObject(stub, async (instance, state) => {
        state.storage.sql.exec("UPDATE d1_sync_outbox SET next_retry_at_ms = ?", Date.now() - 1000);
        const holder = instance as unknown as {
          env: Env;
          __origPrepare?: Env["DB"]["prepare"];
        };
        if (holder.__origPrepare) {
          holder.env.DB.prepare = holder.__origPrepare;
        }
      });

      await runDurableObjectAlarm(stub);

      const d1Event = await env.DB.prepare(
        "SELECT seq, event_type FROM project_events WHERE project_id = ? AND seq = ?"
      )
        .bind(project.id, queuedPayload.seq)
        .first<{ seq: number; event_type: string }>();
      expect(d1Event?.event_type).toBe("lease_renewed");
      expect(sentMessages.some((m) => m.seq === queuedPayload.seq && m.kind === "lease_renewed")).toBe(
        true
      );
    } finally {
      await runInDurableObject(stub, async (instance, state) => {
        const holder = instance as unknown as {
          env: Env;
          __origPrepare?: Env["DB"]["prepare"];
          __origGetWebSockets?: DurableObjectState["getWebSockets"];
        };
        if (holder.__origPrepare) {
          holder.env.DB.prepare = holder.__origPrepare;
          delete holder.__origPrepare;
        }
        if (holder.__origGetWebSockets) {
          state.getWebSockets = holder.__origGetWebSockets;
          delete holder.__origGetWebSockets;
        }
      });
    }
  });

  it("deletes orphan R2 artifact when saveCheckpoint hits STALE_FENCING_TOKEN", async () => {
    const project = await seedProject({ key: "R2CP" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Checkpoint R2 orphan cleanup",
      specMarkdown: "Remove uploaded artifact on conflict",
      acceptanceCriteria: ["Orphan deleted"],
      createdBy: "dev-human",
    });
    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-r2",
    });

    let capturedKey: string | null = null;

    await runInDurableObject(stub, async (instance, state) => {
      const holder = instance as unknown as {
        env: Env;
        __origPut?: Env["ARTIFACTS_BUCKET"]["put"];
      };
      const origPut = holder.env.ARTIFACTS_BUCKET.put.bind(holder.env.ARTIFACTS_BUCKET);
      holder.__origPut = origPut;
      holder.env.ARTIFACTS_BUCKET.put = (async (
        key: string,
        value: unknown,
        options?: R2PutOptions
      ) => {
        capturedKey = key;
        const result = await origPut(key, value as never, options);
        state.storage.sql.exec(
          "UPDATE work_item_state SET active_fencing_token = active_fencing_token + 1, snapshot_json = NULL WHERE work_item_id = ?",
          item.id
        );
        return result;
      }) as Env["ARTIFACTS_BUCKET"]["put"];
    });

    try {
      await expectRpcReject(
        stub.saveCheckpoint({
          workItemId: item.id,
          actorId: "builder-r2",
          fencingToken: lease.fencingToken,
          summary: "Checkpoint with artifact",
          nextStep: "Should conflict",
          artifactPayloadJson: JSON.stringify({ trace: "orphan-check" }),
        }),
        /STALE_FENCING_TOKEN/
      );

      expect(capturedKey).not.toBeNull();
      expect(await env.ARTIFACTS_BUCKET.get(capturedKey ?? "")).toBeNull();
    } finally {
      await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as {
          env: Env;
          __origPut?: Env["ARTIFACTS_BUCKET"]["put"];
        };
        if (holder.__origPut) {
          holder.env.ARTIFACTS_BUCKET.put = holder.__origPut;
          delete holder.__origPut;
        }
      });
    }
  });

  it("deletes orphan R2 verification packet when submitForReview hits STALE_FENCING_TOKEN", async () => {
    const project = await seedProject({ key: "R2REV" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Review R2 orphan cleanup",
      specMarkdown: "Remove uploaded packet on conflict",
      acceptanceCriteria: ["Orphan deleted"],
      createdBy: "dev-human",
    });
    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-r2-rev",
    });

    let capturedKey: string | null = null;

    await runInDurableObject(stub, async (instance, state) => {
      const holder = instance as unknown as {
        env: Env;
        __origPut?: Env["ARTIFACTS_BUCKET"]["put"];
      };
      const origPut = holder.env.ARTIFACTS_BUCKET.put.bind(holder.env.ARTIFACTS_BUCKET);
      holder.__origPut = origPut;
      holder.env.ARTIFACTS_BUCKET.put = (async (
        key: string,
        value: unknown,
        options?: R2PutOptions
      ) => {
        capturedKey = key;
        const result = await origPut(key, value as never, options);
        state.storage.sql.exec(
          "UPDATE work_item_state SET active_fencing_token = active_fencing_token + 1, snapshot_json = NULL WHERE work_item_id = ?",
          item.id
        );
        return result;
      }) as Env["ARTIFACTS_BUCKET"]["put"];
    });

    try {
      await expectRpcReject(
        stub.submitForReview({
          workItemId: item.id,
          actorId: "builder-r2-rev",
          fencingToken: lease.fencingToken,
          summary: "Submitting with packet",
          verificationPacket: {
            summary: "All tests ran",
            testsRun: [{ command: "vitest", passed: true }],
            filesChanged: ["src/index.ts"],
            diffSummary: "1 file changed",
            artifacts: [],
          },
        }),
        /STALE_FENCING_TOKEN/
      );

      expect(capturedKey).not.toBeNull();
      expect(await env.ARTIFACTS_BUCKET.get(capturedKey ?? "")).toBeNull();
    } finally {
      await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as {
          env: Env;
          __origPut?: Env["ARTIFACTS_BUCKET"]["put"];
        };
        if (holder.__origPut) {
          holder.env.ARTIFACTS_BUCKET.put = holder.__origPut;
          delete holder.__origPut;
        }
      });
    }
  });

  it("schedules outbox retry alarm from FIFO head row instead of older follower rows", async () => {
    const project = await seedProject({ key: "OUTBOXHEAD" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Outbox head alarm backoff",
      specMarkdown: "Avoid busy-spin on older follower rows",
      acceptanceCriteria: ["Alarm uses FIFO head next_retry_at_ms"],
      createdBy: "dev-human",
    });
    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-head",
    });

    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as {
        env: Env;
        __origBatch?: Env["DB"]["batch"];
      };
      holder.__origBatch = holder.env.DB.batch.bind(holder.env.DB);
      holder.env.DB.batch = (async () => {
        throw new Error("D1 unavailable");
      }) as Env["DB"]["batch"];
    });

    try {
      await stub.saveCheckpoint({
        workItemId: item.id,
        actorId: "builder-head",
        fencingToken: lease.fencingToken,
        summary: "Head checkpoint",
        nextStep: "Wait for backoff",
        turnsUsedDelta: 1,
        costUsdDelta: 0.1,
      });

      const outboxState = await runInDurableObject(stub, async (_instance, state) => {
        const nowMs = Date.now();
        state.storage.sql.exec(
          `INSERT INTO d1_sync_outbox (
            work_item_id, statements_json, broadcast_json, attempts,
            next_retry_at_ms, last_error, created_at
          ) VALUES (?, ?, NULL, 0, ?, NULL, ?)`,
          item.id,
          JSON.stringify([{ sql: "SELECT 1", params: [] }]),
          nowMs - 60_000,
          new Date(nowMs).toISOString()
        );
        const rows = state.storage.sql
          .exec("SELECT id, next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC")
          .toArray() as Array<{ id: number; next_retry_at_ms: number }>;
        const headId = rows[0]?.id;
        if (headId === undefined) {
          throw new Error("Expected outbox head row");
        }
        state.storage.sql.exec(
          "UPDATE d1_sync_outbox SET next_retry_at_ms = ? WHERE id = ?",
          nowMs - 1_000,
          headId
        );
        return rows.length;
      });
      expect(outboxState).toBeGreaterThanOrEqual(2);

      await runDurableObjectAlarm(stub);

      const { headNextRetryAtMs, scheduledAlarm } = await runInDurableObject(
        stub,
        async (_instance, state) => {
          const headRows = state.storage.sql
            .exec("SELECT id, attempts, next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC LIMIT 1")
            .toArray() as Array<{ id: number; attempts: number; next_retry_at_ms: number }>;
          return {
            headNextRetryAtMs: headRows[0]?.next_retry_at_ms ?? 0,
            scheduledAlarm: await state.storage.getAlarm(),
          };
        }
      );

      expect(headNextRetryAtMs).toBeGreaterThan(Date.now());
      expect(scheduledAlarm).not.toBeNull();
      expect(scheduledAlarm ?? 0).toBeGreaterThanOrEqual(headNextRetryAtMs - 500);
    } finally {
      await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as {
          env: Env;
          __origBatch?: Env["DB"]["batch"];
        };
        if (holder.__origBatch) {
          holder.env.DB.batch = holder.__origBatch;
          delete holder.__origBatch;
        }
      });
    }
  });

  it("tracks approval gate decisions authoritatively in DO SQLite during D1 outages", async () => {
    const project = await seedProject({ key: "GATEOUTAGE" });
    const human = await seedActor({
      id: "gate-outage-human",
      displayName: "Gate Outage Human",
      role: "human",
      scopes: ["tasks:read", "approvals:decide"],
    });
    const builder = await seedActor({
      id: "gate-outage-builder",
      displayName: "Gate Outage Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "approvals:request"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const itemA = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Two gates during outage",
      specMarkdown: "Decide both gates while D1 batch fails",
      acceptanceCriteria: ["Transitions to in_review after second gate"],
      createdBy: human.actor.id,
    });
    const leaseA = await stub.claimTask({
      workItemId: itemA.id,
      actorId: builder.actor.id,
    });
    const gate1 = await stub.requestHumanApproval({
      workItemId: itemA.id,
      actorId: builder.actor.id,
      fencingToken: leaseA.fencingToken,
      gateType: "production_action",
      reason: "Gate 1",
    });

    const gate2Id = generateUlid();
    await env.DB.prepare(
      `INSERT INTO approval_gates (
        id, work_item_id, gate_type, reason, requested_by, status,
        decided_by, decision_note, created_at, decided_at
      ) VALUES (?, ?, 'pr_merge', 'Gate 2', 'system', 'pending', NULL, NULL, ?, NULL)`
    )
      .bind(gate2Id, itemA.id, new Date().toISOString())
      .run();

    const itemB = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Gate created during outage",
      specMarkdown: "Create and decide gate while D1 batch fails",
      acceptanceCriteria: ["Replays cleanly on recovery"],
      createdBy: human.actor.id,
    });
    const leaseB = await stub.claimTask({
      workItemId: itemB.id,
      actorId: builder.actor.id,
    });

    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as {
        env: Env;
        __origBatch?: Env["DB"]["batch"];
        __origPrepare?: Env["DB"]["prepare"];
      };
      const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
      holder.__origBatch = holder.env.DB.batch.bind(holder.env.DB);
      holder.__origPrepare = origPrepare;
      holder.env.DB.batch = (async () => {
        throw new Error("D1 batch unavailable");
      }) as Env["DB"]["batch"];
      holder.env.DB.prepare = ((query: string) => {
        const stmt = origPrepare(query);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = origBind(...values);
          bound.run = async () => {
            throw new Error("D1 write unavailable");
          };
          return bound;
        };
        return stmt;
      }) as Env["DB"]["prepare"];
    });

    try {
      const decidedG1 = await stub.decideApprovalGate({
        gateId: gate1.gate.id,
        actorId: human.actor.id,
        actorRole: "human",
        decision: "approved",
      });
      expect(decidedG1.status).toBe("awaiting_human_approval");

      await expectRpcReject(
        stub.decideApprovalGate({
          gateId: gate1.gate.id,
          actorId: human.actor.id,
          actorRole: "human",
          decision: "approved",
        }),
        /CONFLICT/
      );

      const decidedG2 = await stub.decideApprovalGate({
        gateId: gate2Id,
        actorId: human.actor.id,
        actorRole: "human",
        decision: "approved",
      });
      expect(decidedG2.status).toBe("in_review");

      const gate3 = await stub.requestHumanApproval({
        workItemId: itemB.id,
        actorId: builder.actor.id,
        fencingToken: leaseB.fencingToken,
        gateType: "production_action",
        reason: "Gate 3 during outage",
      });
      expect(gate3.status).toBe("awaiting_human_approval");

      const decidedG3 = await stub.decideApprovalGate({
        gateId: gate3.gate.id,
        actorId: human.actor.id,
        actorRole: "human",
        decision: "approved",
      });
      expect(decidedG3.status).toBe("in_review");

      await expectRpcReject(
        stub.decideApprovalGate({
          gateId: gate3.gate.id,
          actorId: human.actor.id,
          actorRole: "human",
          decision: "approved",
        }),
        /CONFLICT/
      );

      await runInDurableObject(stub, async (instance, state) => {
        const holder = instance as unknown as {
          env: Env;
          __origBatch?: Env["DB"]["batch"];
          __origPrepare?: Env["DB"]["prepare"];
        };
        if (holder.__origBatch) {
          holder.env.DB.batch = holder.__origBatch;
        }
        if (holder.__origPrepare) {
          holder.env.DB.prepare = holder.__origPrepare;
        }
        state.storage.sql.exec(
          "UPDATE d1_sync_outbox SET next_retry_at_ms = ?",
          Date.now() - 1_000
        );
      });

      await runDurableObjectAlarm(stub);

      const remainingOutbox = await runInDurableObject(stub, async (_instance, state) => {
        return state.storage.sql.exec("SELECT id FROM d1_sync_outbox").toArray();
      });
      expect(remainingOutbox.length).toBe(0);

      const d1Gates = await env.DB.prepare(
        "SELECT id, status FROM approval_gates WHERE id IN (?, ?, ?)"
      )
        .bind(gate1.gate.id, gate2Id, gate3.gate.id)
        .all<{ id: string; status: string }>();
      expect(d1Gates.results.length).toBe(3);
      for (const row of d1Gates.results) {
        expect(row.status).toBe("approved");
      }

      const d1ItemA = await env.DB.prepare("SELECT status FROM work_items WHERE id = ?")
        .bind(itemA.id)
        .first<{ status: string }>();
      const d1ItemB = await env.DB.prepare("SELECT status FROM work_items WHERE id = ?")
        .bind(itemB.id)
        .first<{ status: string }>();
      expect(d1ItemA?.status).toBe("in_review");
      expect(d1ItemB?.status).toBe("in_review");
      expect((await stub.getLeaseSnapshot(itemA.id))?.status).toBe("in_review");
      expect((await stub.getLeaseSnapshot(itemB.id))?.status).toBe("in_review");
    } finally {
      await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as {
          env: Env;
          __origBatch?: Env["DB"]["batch"];
          __origPrepare?: Env["DB"]["prepare"];
        };
        if (holder.__origBatch) {
          holder.env.DB.batch = holder.__origBatch;
          delete holder.__origBatch;
        }
        if (holder.__origPrepare) {
          holder.env.DB.prepare = holder.__origPrepare;
          delete holder.__origPrepare;
        }
      });
    }
  });

  it("handles updateWorkItem without throwing when D1 batch and work_items read fail", async () => {
    const project = await seedProject({ key: "UPDOUTAGE" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const existingItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Update during outage",
      specMarkdown: "Original spec",
      acceptanceCriteria: ["Updates survive D1 read/write failures"],
      status: "backlog",
      createdBy: "dev-human",
    });

    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as {
        env: Env;
        __origBatch?: Env["DB"]["batch"];
        __origPrepare?: Env["DB"]["prepare"];
      };
      const origBatch = holder.env.DB.batch.bind(holder.env.DB);
      const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
      holder.__origBatch = origBatch;
      holder.__origPrepare = origPrepare;
      holder.env.DB.batch = (async () => {
        throw new Error("D1 batch unavailable");
      }) as Env["DB"]["batch"];
      holder.env.DB.prepare = ((query: string) => {
        const stmt = origPrepare(query);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = origBind(...values);
          bound.run = async () => {
            throw new Error("D1 write unavailable");
          };
          if (query.includes("SELECT * FROM work_items WHERE id = ?")) {
            bound.first = async () => {
              throw new Error("D1 read unavailable");
            };
          }
          return bound;
        };
        return stmt;
      }) as Env["DB"]["prepare"];
    });

    try {
      const updatedExisting = await stub.updateWorkItem({
        workItemId: existingItem.id,
        actorId: "dev-human",
        actorRole: "human",
        status: "specifying",
        priority: 1,
        lane: "ops",
      });
      expect(updatedExisting.id).toBe(existingItem.id);
      expect(updatedExisting.status).toBe("specifying");
      expect(updatedExisting.priority).toBe(1);
      expect(updatedExisting.lane).toBe("ops");

      const queuedBroadcasts = await runInDurableObject(stub, async (_instance, state) => {
        return state.storage.sql
          .exec(
            "SELECT broadcast_json FROM d1_sync_outbox WHERE work_item_id = ? AND broadcast_json IS NOT NULL",
            existingItem.id
          )
          .toArray() as Array<{ broadcast_json: string }>;
      });
      const kinds = queuedBroadcasts.map(
        (r) => (JSON.parse(r.broadcast_json) as { kind?: string }).kind
      );
      expect(kinds).toContain("work_item_updated");

      const missingInD1Item = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "chore",
        title: "Created during outage",
        specMarkdown: "Not yet in D1",
        acceptanceCriteria: ["Updates without D1 row"],
        status: "backlog",
        createdBy: "dev-human",
      });

      const updatedMissing = await stub.updateWorkItem({
        workItemId: missingInD1Item.id,
        actorId: "dev-human",
        actorRole: "human",
        status: "specifying",
        priority: 0,
        lane: "urgent",
      });
      expect(updatedMissing.id).toBe(missingInD1Item.id);
      expect(updatedMissing.status).toBe("specifying");
      expect(updatedMissing.priority).toBe(0);
      expect(updatedMissing.lane).toBe("urgent");

      await runInDurableObject(stub, async (instance, state) => {
        const holder = instance as unknown as {
          env: Env;
          __origBatch?: Env["DB"]["batch"];
          __origPrepare?: Env["DB"]["prepare"];
        };
        if (holder.__origBatch) {
          holder.env.DB.batch = holder.__origBatch;
        }
        if (holder.__origPrepare) {
          holder.env.DB.prepare = holder.__origPrepare;
        }
        state.storage.sql.exec(
          "UPDATE d1_sync_outbox SET next_retry_at_ms = ?",
          Date.now() - 1_000
        );
      });

      await runDurableObjectAlarm(stub);

      const d1Existing = await env.DB.prepare(
        "SELECT status, priority, lane FROM work_items WHERE id = ?"
      )
        .bind(existingItem.id)
        .first<{ status: string; priority: number; lane: string | null }>();
      expect(d1Existing).toEqual({ status: "specifying", priority: 1, lane: "ops" });

      const d1Missing = await env.DB.prepare(
        "SELECT status, priority, lane FROM work_items WHERE id = ?"
      )
        .bind(missingInD1Item.id)
        .first<{ status: string; priority: number; lane: string | null }>();
      expect(d1Missing).toEqual({ status: "specifying", priority: 0, lane: "urgent" });
    } finally {
      await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as {
          env: Env;
          __origBatch?: Env["DB"]["batch"];
          __origPrepare?: Env["DB"]["prepare"];
        };
        if (holder.__origBatch) {
          holder.env.DB.batch = holder.__origBatch;
          delete holder.__origBatch;
        }
        if (holder.__origPrepare) {
          holder.env.DB.prepare = holder.__origPrepare;
          delete holder.__origPrepare;
        }
      });
    }
  });

  it("coalesces alarm writes within 5s window and updates for earlier or significantly later deadlines", async () => {
    const project = await seedProject({ key: "ALRM" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Coalesce alarm test",
      specMarkdown: "Verify setAlarm coalescing",
      acceptanceCriteria: ["Alarm coalesces"],
      createdBy: "dev-human",
    });

    await stub.claimTask({
      workItemId: item.id,
      actorId: "builder-1",
      ttlSeconds: 60,
    });

    await runInDurableObject(stub, async (instance, state) => {
      const doInstance = instance as unknown as { rescheduleAlarm: () => Promise<void> };
      const setAlarmSpy = vi.spyOn(state.storage, "setAlarm");
      const deleteAlarmSpy = vi.spyOn(state.storage, "deleteAlarm");
      try {
        const baseNow = Date.now();
        const baseExpiry = baseNow + 60_000;
        state.storage.sql.exec(
          "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
          baseExpiry,
          item.id
        );
        await state.storage.setAlarm(baseExpiry);
        setAlarmSpy.mockClear();

        state.storage.sql.exec(
          "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
          baseExpiry + 3_000,
          item.id
        );
        await doInstance.rescheduleAlarm();
        expect(setAlarmSpy).not.toHaveBeenCalled();

        state.storage.sql.exec(
          "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
          baseExpiry - 1_000,
          item.id
        );
        await doInstance.rescheduleAlarm();
        expect(setAlarmSpy).toHaveBeenCalledTimes(1);
        expect(setAlarmSpy).toHaveBeenLastCalledWith(baseExpiry - 1_000);

        state.storage.sql.exec(
          "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
          baseExpiry - 1_000 + 5_000,
          item.id
        );
        await doInstance.rescheduleAlarm();
        expect(setAlarmSpy).toHaveBeenCalledTimes(2);
        expect(setAlarmSpy).toHaveBeenLastCalledWith(baseExpiry + 4_000);

        state.storage.sql.exec(
          "UPDATE work_item_state SET lease_expires_at = NULL WHERE work_item_id = ?",
          item.id
        );
        await doInstance.rescheduleAlarm();
        expect(deleteAlarmSpy).toHaveBeenCalledTimes(1);

        deleteAlarmSpy.mockClear();
        await doInstance.rescheduleAlarm();
        expect(deleteAlarmSpy).not.toHaveBeenCalled();
      } finally {
        setAlarmSpy.mockRestore();
        deleteAlarmSpy.mockRestore();
      }
    });
  });

  it("runs hourly retention sweep in alarm, preserves active/recent data and project_events, and tolerates D1 errors", async () => {
    const project = await seedProject({ key: "RETN" });
    const otherProject = await seedProject({ key: "OTHR" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const nowMs = Date.now();
    const oldWorkerDisconnectedIso = new Date(nowMs - 8 * 24 * 60 * 60 * 1000).toISOString();
    const recentWorkerDisconnectedIso = new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString();
    const connectedIso = new Date(nowMs - 10_000).toISOString();
    const oldD1Iso = new Date(nowMs - 31 * 24 * 60 * 60 * 1000).toISOString();
    const recentD1Iso = new Date(nowMs - 5 * 24 * 60 * 60 * 1000).toISOString();
    const futureExpiresIso = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO vcs_webhook_deliveries (project_id, provider, delivery_id, event_type, received_at) VALUES (?, 'github', 'del-old-proj', 'push', ?)"
      ).bind(project.id, oldD1Iso),
      env.DB.prepare(
        "INSERT INTO vcs_webhook_deliveries (project_id, provider, delivery_id, event_type, received_at) VALUES (?, 'github', 'del-recent-proj', 'push', ?)"
      ).bind(project.id, recentD1Iso),
      env.DB.prepare(
        "INSERT INTO vcs_webhook_deliveries (project_id, provider, delivery_id, event_type, received_at) VALUES (?, 'github', 'del-old-other', 'push', ?)"
      ).bind(otherProject.id, oldD1Iso),
      env.DB.prepare(
        "INSERT INTO worker_device_enrollments (id, device_code_hash, user_code, status, public_key_spki, public_key_fingerprint, device_name, hostname, requested_role, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'spki', 'fp', 'dev', 'host', 'builder', ?, ?, ?)"
      ).bind("enr-old-expired", "hash-1", "CODE-1", "expired", futureExpiresIso, oldD1Iso, oldD1Iso),
      env.DB.prepare(
        "INSERT INTO worker_device_enrollments (id, device_code_hash, user_code, status, public_key_spki, public_key_fingerprint, device_name, hostname, requested_role, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'spki', 'fp', 'dev', 'host', 'builder', ?, ?, ?)"
      ).bind("enr-old-denied", "hash-2", "CODE-2", "denied", futureExpiresIso, oldD1Iso, oldD1Iso),
      env.DB.prepare(
        "INSERT INTO worker_device_enrollments (id, device_code_hash, user_code, status, public_key_spki, public_key_fingerprint, device_name, hostname, requested_role, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'spki', 'fp', 'dev', 'host', 'builder', ?, ?, ?)"
      ).bind("enr-old-consumed", "hash-3", "CODE-3", "consumed", futureExpiresIso, oldD1Iso, oldD1Iso),
      env.DB.prepare(
        "INSERT INTO worker_device_enrollments (id, device_code_hash, user_code, status, public_key_spki, public_key_fingerprint, device_name, hostname, requested_role, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'spki', 'fp', 'dev', 'host', 'builder', ?, ?, ?)"
      ).bind("enr-recent-expired", "hash-4", "CODE-4", "expired", futureExpiresIso, recentD1Iso, recentD1Iso),
      env.DB.prepare(
        "INSERT INTO worker_device_enrollments (id, device_code_hash, user_code, status, public_key_spki, public_key_fingerprint, device_name, hostname, requested_role, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'spki', 'fp', 'dev', 'host', 'builder', ?, ?, ?)"
      ).bind("enr-old-pending", "hash-5", "CODE-5", "pending", futureExpiresIso, oldD1Iso, oldD1Iso),
      env.DB.prepare(
        "INSERT INTO worker_device_enrollments (id, device_code_hash, user_code, status, public_key_spki, public_key_fingerprint, device_name, hostname, requested_role, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'spki', 'fp', 'dev', 'host', 'builder', ?, ?, ?)"
      ).bind("enr-old-approved", "hash-6", "CODE-6", "approved", futureExpiresIso, oldD1Iso, oldD1Iso),
      env.DB.prepare(
        "INSERT INTO project_events (project_id, seq, lane, source, work_item_id, event_type, event_line, payload_json, created_at) VALUES (?, 1, NULL, 'system', NULL, 'note', 'keep event', '{}', ?)"
      ).bind(project.id, oldD1Iso),
    ]);

    await runInDurableObject(stub, async (_instance, state) => {
      const insertWorker = (
        clientId: string,
        status: string,
        disconnectedAt: string | null,
        heartbeatMs: number
      ) => {
        state.storage.sql.exec(
          `INSERT INTO worker_clients (
            client_id, project_id, actor_id, actor_display_name, client_name, hostname,
            lane, runtime, max_concurrency, role, review_focus, is_advisory,
            status, active_jobs_json, completed_count, failed_count, version,
            connected_at, last_heartbeat_at, last_heartbeat_ms, disconnected_at
          ) VALUES (?, ?, 'actor-1', 'Actor', ?, 'host', NULL, 'codex', 1, 'builder', NULL, 0, ?, '[]', 0, 0, '1.0.0', ?, ?, ?, ?)`,
          clientId,
          project.id,
          clientId,
          status,
          connectedIso,
          connectedIso,
          heartbeatMs,
          disconnectedAt
        );
      };
      insertWorker("w-old-disc", "disconnected", oldWorkerDisconnectedIso, nowMs - 8 * 86_400_000);
      insertWorker(
        "w-recent-disc",
        "disconnected",
        recentWorkerDisconnectedIso,
        nowMs - 2 * 86_400_000
      );
      insertWorker("w-connected", "idle", null, nowMs);
      await state.storage.setAlarm(nowMs + 10_000);
    });

    await runDurableObjectAlarm(stub);

    const ClientIdRowSchema = z.object({ client_id: z.string() });
    await runInDurableObject(stub, async (_instance, state) => {
      const remainingWorkers = state.storage.sql
        .exec("SELECT client_id FROM worker_clients ORDER BY client_id ASC")
        .toArray()
        .map((row) => ClientIdRowSchema.parse(row).client_id);
      expect(remainingWorkers).toEqual(["w-connected", "w-recent-disc"]);
      const lastSweep = await state.storage.get<number>("last_retention_sweep_at");
      expect(typeof lastSweep).toBe("number");
    });

    const deliveries = await env.DB.prepare(
      "SELECT delivery_id FROM vcs_webhook_deliveries ORDER BY delivery_id ASC"
    ).all<{ delivery_id: string }>();
    expect(deliveries.results.map((r) => r.delivery_id)).toEqual([
      "del-old-other",
      "del-recent-proj",
    ]);

    const enrollments = await env.DB.prepare(
      "SELECT id FROM worker_device_enrollments ORDER BY id ASC"
    ).all<{ id: string }>();
    expect(enrollments.results.map((r) => r.id)).toEqual([
      "enr-old-approved",
      "enr-old-pending",
      "enr-recent-expired",
    ]);

    const events = await env.DB.prepare(
      "SELECT seq FROM project_events WHERE project_id = ?"
    )
      .bind(project.id)
      .all<{ seq: number }>();
    expect(events.results).toHaveLength(1);

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO worker_clients (
          client_id, project_id, actor_id, actor_display_name, client_name, hostname,
          lane, runtime, max_concurrency, role, review_focus, is_advisory,
          status, active_jobs_json, completed_count, failed_count, version,
          connected_at, last_heartbeat_at, last_heartbeat_ms, disconnected_at
        ) VALUES ('w-old-disc-2', ?, 'actor-1', 'Actor', 'w-old-disc-2', 'host', NULL, 'codex', 1, 'builder', NULL, 0, 'disconnected', '[]', 0, 0, '1.0.0', ?, ?, ?, ?)`,
        project.id,
        connectedIso,
        connectedIso,
        nowMs - 8 * 86_400_000,
        oldWorkerDisconnectedIso
      );
      await state.storage.setAlarm(nowMs + 10_000);
    });

    await runDurableObjectAlarm(stub);

    await runInDurableObject(stub, async (_instance, state) => {
      const remainingWorkers = state.storage.sql
        .exec("SELECT client_id FROM worker_clients WHERE client_id = 'w-old-disc-2'")
        .toArray();
      expect(remainingWorkers).toHaveLength(1);
    });

    await runInDurableObject(stub, async (instance, state) => {
      const holder = instance as unknown as { env: Env };
      const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
      const prepareSpy = vi.spyOn(holder.env.DB, "prepare").mockImplementation((query: string) => {
        if (query.includes("DELETE FROM vcs_webhook_deliveries")) {
          throw new Error("simulated D1 outage during retention sweep");
        }
        return origPrepare(query);
      });
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const setAlarmSpy = vi.spyOn(state.storage, "setAlarm");
      const prevSweepAt = Date.now() - 2 * 60 * 60 * 1000;
      await state.storage.put("last_retention_sweep_at", prevSweepAt);
      await state.storage.setAlarm(Date.now() + 10_000);
      setAlarmSpy.mockClear();

      try {
        await expect(instance.alarm()).resolves.toBeUndefined();
        expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
        const loggedRaw = consoleErrorSpy.mock.calls[0]?.[0];
        expect(typeof loggedRaw).toBe("string");
        const logged = z
          .object({
            level: z.literal("error"),
            event: z.literal("retention_sweep_d1_error"),
            projectId: z.literal(project.id),
            error: z.object({
              name: z.string(),
              message: z.string(),
            }),
          })
          .parse(JSON.parse(String(loggedRaw)));
        expect(logged.error.message).toContain("simulated D1 outage during retention sweep");
        const updatedSweepAt = await state.storage.get<number>("last_retention_sweep_at");
        expect(updatedSweepAt).toBeGreaterThan(prevSweepAt);
        expect(setAlarmSpy).toHaveBeenCalled();
      } finally {
        prepareSpy.mockRestore();
        consoleErrorSpy.mockRestore();
        setAlarmSpy.mockRestore();
      }
    });
  });

  it("rejects malformed percent-encoded WS project IDs, supports trailing slash replay, and emits replay_truncated past 200 rows", async () => {
    const project = await seedProject({ key: "WSRPL" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const badNoQuery = await stub.fetch(
      new Request("https://example.com/ws/projects/%E0%A4%A", {
        headers: { Upgrade: "websocket", Connection: "Upgrade" },
      })
    );
    expect(badNoQuery.status).toBe(400);

    const badWithQuery = await stub.fetch(
      new Request("https://example.com/ws/projects/%E0%A4%A?afterSeq=0", {
        headers: { Upgrade: "websocket", Connection: "Upgrade" },
      })
    );
    expect(badWithQuery.status).toBe(400);

    const createdAt = new Date().toISOString();
    const statements = Array.from({ length: 205 }, (_, idx) => {
      const seq = idx + 1;
      return env.DB.prepare(
        `INSERT INTO project_events (
          project_id, seq, lane, source, work_item_id, event_type, event_line, payload_json, created_at
        ) VALUES (?, ?, NULL, 'system', NULL, 'note', ?, ?, ?)`
      ).bind(
        project.id,
        seq,
        `event-${seq}`,
        JSON.stringify({ kind: "event", index: seq }),
        createdAt
      );
    });
    await env.DB.batch(statements);

    const wsRes = await stub.fetch(
      new Request(`https://example.com/ws/projects/${project.id}/?afterSeq=0`, {
        headers: { Upgrade: "websocket", Connection: "Upgrade" },
      })
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket;
    expect(ws).toBeDefined();
    if (!ws) {
      throw new Error("Expected WebSocket");
    }

    const ReplayFrameSchema = z.union([
      z.object({
        kind: z.literal("replay_truncated"),
        afterSeq: z.number(),
        lastReplayedSeq: z.number(),
        limit: z.number(),
      }),
      z.object({
        seq: z.number(),
        eventLine: z.string(),
      }),
    ]);

    const frames: Array<z.infer<typeof ReplayFrameSchema>> = [];
    ws.accept();
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        frames.push(ReplayFrameSchema.parse(JSON.parse(event.data)));
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    ws.close();

    expect(frames).toHaveLength(201);
    expect(frames[0]).toMatchObject({ seq: 1, eventLine: "event-1" });
    expect(frames[199]).toMatchObject({ seq: 200, eventLine: "event-200" });
    expect(frames[200]).toEqual({
      kind: "replay_truncated",
      afterSeq: 0,
      lastReplayedSeq: 200,
      limit: 200,
    });
  });

  it("rejects renewReview outside in_review and rolls back claimReview lease on concurrent finalized verdict", async () => {
    const project = await seedProject({ key: "REVEC" });
    const builder = await seedActor({
      id: "revec-builder",
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewer = await seedActor({
      id: "revec-reviewer",
      displayName: "Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Review edge cases",
      specMarkdown: "Verify renewReview and claimReview race handling",
      acceptanceCriteria: ["Reject stale renew and roll back conflicting lease"],
      createdBy: "dev-human",
    });

    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: builder.actor.id,
    });
    await stub.submitForReview({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease.fencingToken,
      summary: "Ready for review",
      filesChanged: ["src/index.ts"],
    });

    const activeReviewLease = await stub.claimReview({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-race-1",
    });

    await stub.submitReviewVerdict({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      verdict: "block",
      reviewedSha: "sha-race-1",
      summary: "Needs changes",
      reviewLeaseId: activeReviewLease.leaseId,
    });

    // Re-insert a synthetic active lease while work item is in changes_requested
    const nowMs = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO review_leases (
          work_item_id, focus, reviewed_sha, lease_id, project_id, actor_id,
          expires_at_ms, created_at, updated_at
        ) VALUES (?, 'code', 'sha-race-1', 'synthetic-lease-1', ?, ?, ?, ?, ?)`,
        item.id,
        project.id,
        reviewer.actor.id,
        nowMs + 60_000,
        new Date(nowMs).toISOString(),
        new Date(nowMs).toISOString()
      );
    });

    await expectRpcReject(
      stub.renewReview({
        workItemId: item.id,
        actorId: reviewer.actor.id,
        actorRole: "reviewer_agent",
        leaseId: "synthetic-lease-1",
      }),
      /INVALID_TRANSITION/
    );

    const lease2 = await stub.claimTask({
      workItemId: item.id,
      actorId: builder.actor.id,
    });
    await stub.submitForReview({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease2.fencingToken,
      summary: "Ready again",
      filesChanged: ["src/index.ts"],
    });

    await expectRpcReject(
      stub.claimReview({
        workItemId: item.id,
        actorId: reviewer.actor.id,
        actorRole: "reviewer_agent",
        focus: "code",
        reviewedSha: "sha-race-1",
      }),
      /CONFLICT/
    );

    await runInDurableObject(stub, async (instance, state) => {
      const holder = instance as unknown as { env: Env };
      const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
      let verdictChecks = 0;
      const prepareSpy = vi.spyOn(holder.env.DB, "prepare").mockImplementation((query: string) => {
        if (query.includes("SELECT verdict FROM review_verdicts")) {
          verdictChecks += 1;
          if (verdictChecks === 2) {
            return {
              bind: () => ({
                all: async () => ({
                  results: [{ verdict: "pass" }],
                }),
              }),
            } as unknown as D1PreparedStatement;
          }
        }
        return origPrepare(query);
      });

      try {
        await expect(
          instance.claimReview({
            workItemId: item.id,
            actorId: reviewer.actor.id,
            actorRole: "reviewer_agent",
            focus: "security",
            reviewedSha: "sha-race-2",
          })
        ).rejects.toThrow(/already finalized with 'pass'/);

        expect(verdictChecks).toBe(2);
        const remainingLeases = state.storage.sql
          .exec(
            "SELECT lease_id FROM review_leases WHERE work_item_id = ? AND focus = 'security' AND reviewed_sha = 'sha-race-2'",
            item.id
          )
          .toArray();
        expect(remainingLeases).toHaveLength(0);
      } finally {
        prepareSpy.mockRestore();
      }
    });
  });

  it("logs structured warnings for corrupt persisted JSON decoders without leaking raw payloads", async () => {
    const project = await seedProject({ key: "BADJSON" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Corrupt external wait test",
      specMarkdown: "Check warning emission",
      acceptanceCriteria: ["Emits structured logs"],
      createdBy: "dev-human",
    });

    const parseWarnEvents = (calls: unknown[][]) =>
      calls
        .filter((args) => args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{"))
        .map((args) =>
          z
            .object({
              level: z.literal("warn"),
              event: z.string(),
              timestamp: z.string(),
            })
            .passthrough()
            .parse(JSON.parse(String(args[0])))
        );

    const jobsSecret = "RAW_JOBS_SECRET_MARKER";
    const detailsSecret = "RAW_DETAILS_SECRET_MARKER";
    const waitSecret = "RAW_WAIT_SECRET_MARKER";
    const replaySecret = "RAW_REPLAY_SECRET_MARKER";
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    let logCorruptId = 0;
    let logInvalidId = 0;

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        `INSERT INTO worker_clients (
          client_id, project_id, actor_id, actor_display_name, client_name, hostname,
          lane, runtime, max_concurrency, status, active_jobs_json, completed_count,
          failed_count, version, connected_at, last_heartbeat_at, last_heartbeat_ms, disconnected_at
        ) VALUES (?, ?, 'actor-1', 'Actor 1', 'Worker 1', 'host-1', NULL, 'agy', 1, 'disconnected', ?, 0, 0, NULL, ?, ?, ?, ?)`,
        "w-corrupt-json",
        project.id,
        `{${jobsSecret}`,
        nowIso,
        nowIso,
        nowMs,
        nowIso
      );
      state.storage.sql.exec(
        `INSERT INTO worker_clients (
          client_id, project_id, actor_id, actor_display_name, client_name, hostname,
          lane, runtime, max_concurrency, status, active_jobs_json, completed_count,
          failed_count, version, connected_at, last_heartbeat_at, last_heartbeat_ms, disconnected_at
        ) VALUES (?, ?, 'actor-1', 'Actor 1', 'Worker 2', 'host-2', NULL, 'agy', 1, 'disconnected', ?, 0, 0, NULL, ?, ?, ?, ?)`,
        "w-invalid-schema",
        project.id,
        JSON.stringify({ bad: jobsSecret }),
        nowIso,
        nowIso,
        nowMs,
        nowIso
      );

      state.storage.sql.exec(
        `INSERT INTO worker_logs (
          project_id, client_id, client_name, actor_id, kind, level, stream, event,
          message, work_item_id, item_key, run_id, details_json, timestamp
        ) VALUES (?, 'w-corrupt-json', 'Worker 1', 'actor-1', 'log', 'info', 'daemon', 'test', 'bad json', NULL, NULL, NULL, ?, ?)`,
        project.id,
        `{${detailsSecret}`,
        nowIso
      );
      logCorruptId = Number(
        (state.storage.sql.exec("SELECT last_insert_rowid() AS id").one() as { id: number }).id
      );

      state.storage.sql.exec(
        `INSERT INTO worker_logs (
          project_id, client_id, client_name, actor_id, kind, level, stream, event,
          message, work_item_id, item_key, run_id, details_json, timestamp
        ) VALUES (?, 'w-invalid-schema', 'Worker 2', 'actor-1', 'log', 'info', 'daemon', 'test', 'bad schema', NULL, NULL, NULL, ?, ?)`,
        project.id,
        JSON.stringify([detailsSecret]),
        nowIso
      );
      logInvalidId = Number(
        (state.storage.sql.exec("SELECT last_insert_rowid() AS id").one() as { id: number }).id
      );
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const workers = await stub.listWorkerClients({
        projectId: project.id,
        includeDisconnected: true,
      });
      const corruptWorker = workers.workers.find((w) => w.clientId === "w-corrupt-json");
      const invalidWorker = workers.workers.find((w) => w.clientId === "w-invalid-schema");
      expect(corruptWorker?.activeJobs).toEqual([]);
      expect(invalidWorker?.activeJobs).toEqual([]);

      await runInDurableObject(stub, async (instance) => {
        const logs = await instance.listWorkerLogs({ projectId: project.id });
        expect(logs.entries.find((e) => e.id === logCorruptId)?.details).toBeNull();
        expect(logs.entries.find((e) => e.id === logInvalidId)?.details).toBeNull();
      });

      await runInDurableObject(stub, async (instance, state) => {
        state.storage.sql.exec(
          "UPDATE work_item_state SET external_wait_json = ? WHERE work_item_id = ?",
          `{${waitSecret}`,
          item.id
        );
        await instance.updateWorkItem({
          workItemId: item.id,
          actorId: "dev-human",
          actorRole: "human",
          status: "backlog",
        });

        state.storage.sql.exec(
          "UPDATE work_item_state SET external_wait_json = ? WHERE work_item_id = ?",
          JSON.stringify({ invalid: waitSecret }),
          item.id
        );
        await instance.updateWorkItem({
          workItemId: item.id,
          actorId: "dev-human",
          actorRole: "human",
          status: "specifying",
        });
      });

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO project_events (
            project_id, seq, lane, source, work_item_id, event_type, event_line, payload_json, created_at
          ) VALUES (?, 9001, NULL, 'system', NULL, 'note', 'bad-json', ?, ?)`
        ).bind(project.id, `{${replaySecret}`, nowIso),
        env.DB.prepare(
          `INSERT INTO project_events (
            project_id, seq, lane, source, work_item_id, event_type, event_line, payload_json, created_at
          ) VALUES (?, 9002, NULL, 'system', NULL, 'note', 'bad-shape', ?, ?)`
        ).bind(project.id, JSON.stringify([replaySecret]), nowIso),
      ]);

      const wsRes = await stub.fetch(
        new Request(`https://example.com/ws/projects/${project.id}?afterSeq=9000`, {
          headers: { Upgrade: "websocket", Connection: "Upgrade" },
        })
      );
      expect(wsRes.status).toBe(101);
      wsRes.webSocket?.accept();
      wsRes.webSocket?.close();

      const allRaw = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(allRaw).not.toContain(jobsSecret);
      expect(allRaw).not.toContain(detailsSecret);
      expect(allRaw).not.toContain(waitSecret);
      expect(allRaw).not.toContain(replaySecret);

      const events = parseWarnEvents(warnSpy.mock.calls);

      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "worker_active_jobs_parse_failed",
            clientId: "w-corrupt-json",
          }),
          expect.objectContaining({
            event: "worker_active_jobs_invalid_schema",
            clientId: "w-invalid-schema",
            issueCount: expect.any(Number),
          }),
          expect.objectContaining({
            event: "worker_log_details_parse_failed",
            logId: logCorruptId,
          }),
          expect.objectContaining({
            event: "worker_log_details_invalid_schema",
            logId: logInvalidId,
            issueCount: expect.any(Number),
          }),
          expect.objectContaining({
            event: "external_wait_parse_failed",
            workItemId: item.id,
          }),
          expect.objectContaining({
            event: "external_wait_invalid_schema",
            workItemId: item.id,
            issueCount: expect.any(Number),
          }),
          expect.objectContaining({
            event: "ws_replay_payload_parse_failed",
            seq: 9001,
          }),
          expect.objectContaining({
            event: "ws_replay_payload_invalid_shape",
            seq: 9002,
          }),
        ])
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("logs structured warnings for D1 hydrate, sync outbox queueing, outbox flush failure, and post-sync read failure", async () => {
    const project = await seedProject({ key: "D1WARN" });
    const human = await seedActor({
      id: "d1warn-human",
      displayName: "D1Warn Human",
      role: "human",
      scopes: ["tasks:read", "approvals:decide"],
    });
    const builder = await seedActor({
      id: "d1warn-builder",
      displayName: "D1Warn Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "approvals:request"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "D1 warning coverage",
      specMarkdown: "Verify D1 fallback warnings",
      acceptanceCriteria: ["Logs structured JSON warnings"],
      createdBy: human.actor.id,
    });
    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: builder.actor.id,
    });
    const gateRes = await stub.requestHumanApproval({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease.fencingToken,
      gateType: "production_action",
      reason: "Test hydrate warning",
    });

    const parseWarnEvents = (calls: unknown[][]) =>
      calls
        .filter((args) => args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{"))
        .map((args) =>
          z
            .object({
              level: z.literal("warn"),
              event: z.string(),
              timestamp: z.string(),
            })
            .passthrough()
            .parse(JSON.parse(String(args[0])))
        );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await runInDurableObject(stub, async (instance, state) => {
        const holder = instance as unknown as { env: Env };
        const origBatch = holder.env.DB.batch.bind(holder.env.DB);
        const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
        let failWrites = false;
        let failWorkItemsRead = false;
        let failApprovalHydrate = true;

        holder.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
          if (failWrites) {
            throw new Error("simulated batch failure");
          }
          return origBatch(statements);
        }) as Env["DB"]["batch"];

        holder.env.DB.prepare = ((query: string) => {
          const stmt = origPrepare(query);
          const origBind = stmt.bind.bind(stmt);
          stmt.bind = (...values: unknown[]) => {
            const bound = origBind(...values);
            if (failWrites) {
              bound.run = async () => {
                throw new Error("simulated batch failure");
              };
            }
            if (failApprovalHydrate && query.includes("SELECT * FROM approval_gates WHERE work_item_id = ?")) {
              bound.all = async () => {
                throw new Error("simulated approval hydrate failure");
              };
            }
            if (failWorkItemsRead && query.includes("SELECT * FROM work_items WHERE id = ?")) {
              bound.first = async () => {
                throw new Error("simulated post-sync read failure");
              };
            }
            return bound;
          };
          return stmt;
        }) as Env["DB"]["prepare"];

        try {
          await instance.decideApprovalGate({
            gateId: gateRes.gate.id,
            actorId: human.actor.id,
            actorRole: "human",
            decision: "approved",
            decisionNote: "Approved despite hydrate outage",
          });

          failApprovalHydrate = false;
          failWrites = true;
          failWorkItemsRead = true;

          await instance.updateWorkItem({
            workItemId: item.id,
            actorId: human.actor.id,
            actorRole: "human",
            priority: 1,
          });

          state.storage.sql.exec(
            "UPDATE d1_sync_outbox SET next_retry_at_ms = ? WHERE work_item_id = ?",
            Date.now() - 1000,
            item.id
          );
          await instance.alarm();
        } finally {
          holder.env.DB.batch = origBatch;
          holder.env.DB.prepare = origPrepare;
        }
      });

      const events = parseWarnEvents(warnSpy.mock.calls);

      const hydrateEvent = z
        .object({
          level: z.literal("warn"),
          event: z.literal("approval_gates_d1_hydrate_failed"),
          workItemId: z.literal(item.id),
          error: z.object({ name: z.string(), message: z.string() }),
        })
        .parse(events.find((e) => e.event === "approval_gates_d1_hydrate_failed"));
      expect(hydrateEvent.error.message).toContain("simulated approval hydrate failure");

      const queuedEvent = z
        .object({
          level: z.literal("warn"),
          event: z.literal("d1_sync_queued_outbox"),
          workItemId: z.literal(item.id),
          statementCount: z.number().int().positive(),
          error: z.object({ name: z.string(), message: z.string() }),
        })
        .parse(events.find((e) => e.event === "d1_sync_queued_outbox"));
      expect(queuedEvent.error.message).toContain("simulated batch failure");

      const readFailedEvent = z
        .object({
          level: z.literal("warn"),
          event: z.literal("work_item_post_sync_read_failed"),
          workItemId: z.literal(item.id),
          synced: z.literal(false),
          error: z.object({ name: z.string(), message: z.string() }),
        })
        .parse(events.find((e) => e.event === "work_item_post_sync_read_failed"));
      expect(readFailedEvent.error.message).toContain("simulated post-sync read failure");

      const flushFailedEvent = z
        .object({
          level: z.literal("warn"),
          event: z.literal("d1_outbox_flush_failed"),
          outboxId: z.number().int().positive(),
          workItemId: z.literal(item.id),
          attempts: z.number().int().min(2),
          nextRetryAtMs: z.number().int().positive(),
          error: z.object({ name: z.string(), message: z.string() }),
        })
        .parse(events.find((e) => e.event === "d1_outbox_flush_failed"));
      expect(flushFailedEvent.error.message).toContain("simulated batch failure");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("mirrors review_leases to D1, emits review_lease_* events, populates read projections, and clears on in_review exit", async () => {
    const project = await seedProject({ key: "RLMIRROR" });
    const builder = await seedActor({
      id: "builder-rl",
      displayName: "Builder RL",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewerA = await seedActor({
      id: "reviewer-rl-a",
      displayName: "Reviewer RL A",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const reviewerB = await seedActor({
      id: "reviewer-rl-b",
      displayName: "Reviewer RL B",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const human = await seedActor({
      id: "human-rl",
      displayName: "Human RL",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const moveToInReview = async (title: string, budget?: { maxCostUsd?: number }) => {
      const item = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title,
        specMarkdown: "Spec",
        acceptanceCriteria: ["Done"],
        budget,
        createdBy: human.actor.id,
      });
      const lease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });
      await stub.submitForReview({
        workItemId: item.id,
        actorId: builder.actor.id,
        fencingToken: lease.fencingToken,
        summary: "Ready",
        filesChanged: ["src/app.ts"],
      });
      return item;
    };

    const countD1Leases = async (workItemId: string) => {
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM review_leases WHERE work_item_id = ?"
      )
        .bind(workItemId)
        .first<{ cnt: number }>();
      return row?.cnt ?? 0;
    };

    // 1. claimReview -> renewReview -> read projections -> releaseReview
    const item1 = await moveToInReview("Item 1");
    const claimedCode = await stub.claimReview({
      workItemId: item1.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-111",
    });
    const claimedSec = await stub.claimReview({
      workItemId: item1.id,
      actorId: reviewerB.actor.id,
      actorRole: "reviewer_agent",
      focus: "security",
      reviewedSha: "sha-111",
    });
    expect(await countD1Leases(item1.id)).toBe(2);

    const renewed = await stub.renewReview({
      workItemId: item1.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      leaseId: claimedCode.leaseId,
      ttlSeconds: 1800,
    });
    const d1Renewed = await env.DB.prepare(
      "SELECT expires_at_ms FROM review_leases WHERE lease_id = ?"
    )
      .bind(claimedCode.leaseId)
      .first<{ expires_at_ms: number }>();
    expect(d1Renewed?.expires_at_ms).toBe(Date.parse(renewed.expiresAt));

    const board = await getProjectBoard(env.DB, project.id);
    const boardItem1 = board.items.find((i) => i.id === item1.id);
    expect(boardItem1?.reviewLeases).toHaveLength(2);

    const detail = await getWorkItemDetail(env.DB, item1.id);
    expect(detail.workItem.reviewLeases).toHaveLength(2);

    const telemetry = await getProjectTelemetry(env.DB, project.id);
    expect(telemetry.activeLeases).toBe(2);
    expect(
      telemetry.actorRoleBreakdown?.find((r) => r.role === "reviewer_agent")?.activeLeases
    ).toBe(2);

    // Multi-focus pass verdict removes only code lease
    await stub.submitReviewVerdict({
      workItemId: item1.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      verdict: "pass",
      reviewedSha: "sha-111",
      reviewLeaseId: claimedCode.leaseId,
    });
    expect(await countD1Leases(item1.id)).toBe(1);

    await stub.releaseReview({
      workItemId: item1.id,
      actorId: reviewerB.actor.id,
      actorRole: "reviewer_agent",
      leaseId: claimedSec.leaseId,
      reason: "done_checking",
    });
    expect(await countD1Leases(item1.id)).toBe(0);

    // 2. Expiry clears DO + D1 + emits review_lease_expired
    const claimExpire = await stub.claimReview({
      workItemId: item1.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "perf",
      reviewedSha: "sha-111",
    });
    const pastMs = Date.now() - 5_000;
    await env.DB.prepare("UPDATE review_leases SET expires_at_ms = ? WHERE lease_id = ?")
      .bind(pastMs, claimExpire.leaseId)
      .run();
    await runInDurableObject(stub, async (instance) => {
      const doCtx = (instance as unknown as { ctx: DurableObjectState }).ctx;
      doCtx.storage.sql.exec(
        "UPDATE review_leases SET expires_at_ms = ? WHERE lease_id = ?",
        pastMs,
        claimExpire.leaseId
      );
      await instance.alarm();
    });
    expect(await countD1Leases(item1.id)).toBe(0);

    const eventsRes = await env.DB.prepare(
      "SELECT event_type FROM project_events WHERE project_id = ? AND work_item_id = ? ORDER BY seq ASC"
    )
      .bind(project.id, item1.id)
      .all<{ event_type: string }>();
    const eventTypes = eventsRes.results.map((r) => r.event_type);
    expect(eventTypes).toEqual(
      expect.arrayContaining([
        "review_lease_claimed",
        "review_lease_renewed",
        "review_lease_released",
        "review_lease_expired",
      ])
    );

    // 3. requestHumanApproval clears all review leases on in_review exit
    const item2 = await moveToInReview("Item 2 approval");
    const appLeaseA = await stub.claimReview({
      workItemId: item2.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-222",
    });
    await stub.claimReview({
      workItemId: item2.id,
      actorId: reviewerB.actor.id,
      actorRole: "reviewer_agent",
      focus: "security",
      reviewedSha: "sha-222",
    });
    await stub.requestHumanApproval({
      workItemId: item2.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      gateType: "production_action",
      reason: "Check migration",
      reviewLeaseId: appLeaseA.leaseId,
    });
    expect(await countD1Leases(item2.id)).toBe(0);

    // 4. updateWorkItem exit clears review leases
    const item3 = await moveToInReview("Item 3 update");
    await stub.claimReview({
      workItemId: item3.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-333",
    });
    await stub.updateWorkItem({
      workItemId: item3.id,
      actorId: human.actor.id,
      actorRole: "human",
      status: "changes_requested",
    });
    expect(await countD1Leases(item3.id)).toBe(0);

    // 5. recordUsage quarantine clears review leases
    const item4 = await moveToInReview("Item 4 quarantine", { maxCostUsd: 0.5 });
    await stub.claimReview({
      workItemId: item4.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-444",
    });
    await stub.recordUsage({
      workItemId: item4.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      runId: "run-quarantine-rl",
      runtime: "claude",
      turnsDelta: 1,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 0,
      costUsdDelta: 1.0,
      costSource: "reported",
    });
    expect(await countD1Leases(item4.id)).toBe(0);

    // 6. transitionFromWebhook clears review leases
    const item5 = await moveToInReview("Item 5 webhook");
    await stub.claimReview({
      workItemId: item5.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-555",
    });
    await stub.transitionFromWebhook({
      workItemId: item5.id,
      toStatus: "changes_requested",
      reason: "CI failed",
    });
    expect(await countD1Leases(item5.id)).toBe(0);

    // 7. markMergedAndUnlock clears review leases
    const item6 = await moveToInReview("Item 6 merged");
    await stub.claimReview({
      workItemId: item6.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-666",
    });
    await stub.markMergedAndUnlock({
      workItemId: item6.id,
      prNumber: 99,
      mergedAt: new Date().toISOString(),
    });
    expect(await countD1Leases(item6.id)).toBe(0);
  });

  it("preserves concurrent review lease mutations when claimReview rolls back after post-tx eligibility failure", async () => {
    const project = await seedProject({ key: "RLRBCK" });
    const builder = await seedActor({
      id: "builder-rl-rbck",
      displayName: "Builder Rollback",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewerA = await seedActor({
      id: "reviewer-rl-rbck-a",
      displayName: "Reviewer A",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const reviewerB = await seedActor({
      id: "reviewer-rl-rbck-b",
      displayName: "Reviewer B",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const human = await seedActor({
      id: "human-rl-rbck",
      displayName: "Human Rollback",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Concurrent rollback item",
      specMarkdown: "Spec",
      acceptanceCriteria: ["Done"],
      createdBy: human.actor.id,
    });
    const workLease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });
    await stub.submitForReview({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: workLease.fencingToken,
      summary: "Ready",
      filesChanged: ["src/app.ts"],
    });

    const result = await runInDurableObject(stub, async (instance, state) => {
      const holder = instance as unknown as { env: Env };
      const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
      let codeEligibilityCalls = 0;
      let concurrentLeaseId: string | null = null;
      let caughtMessage = "";

      holder.env.DB.prepare = ((query: string) => {
        const stmt = origPrepare(query);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...values: unknown[]) => {
          const bound = origBind(...values);
          if (query.includes("SELECT verdict FROM review_verdicts")) {
            const origAll = bound.all.bind(bound);
            bound.all = (async () => {
              if (values[1] === "code") {
                codeEligibilityCalls += 1;
                if (codeEligibilityCalls === 2) {
                  const concurrent = await instance.claimReview({
                    workItemId: item.id,
                    actorId: reviewerB.actor.id,
                    actorRole: "reviewer_agent",
                    focus: "security",
                    reviewedSha: "sha-rbck-1",
                  });
                  concurrentLeaseId = concurrent.leaseId;
                  return {
                    success: true,
                    meta: {},
                    results: [{ verdict: "pass" }],
                  };
                }
              }
              return origAll();
            }) as typeof bound.all;
          }
          return bound;
        };
        return stmt;
      }) as Env["DB"]["prepare"];

      try {
        await instance.claimReview({
          workItemId: item.id,
          actorId: reviewerA.actor.id,
          actorRole: "reviewer_agent",
          focus: "code",
          reviewedSha: "sha-rbck-1",
        });
      } catch (error) {
        caughtMessage = error instanceof Error ? error.message : String(error);
      } finally {
        holder.env.DB.prepare = origPrepare;
      }

      const leases = state.storage.sql
        .exec(
          "SELECT lease_id, focus, actor_id, reviewed_sha FROM review_leases WHERE work_item_id = ?",
          item.id
        )
        .toArray() as Array<{
        lease_id: string;
        focus: string;
        actor_id: string;
        reviewed_sha: string;
      }>;
      const stateRow = state.storage.sql
        .exec("SELECT snapshot_json FROM work_item_state WHERE work_item_id = ?", item.id)
        .one() as { snapshot_json: string };
      const snapshot = JSON.parse(stateRow.snapshot_json) as {
        value: unknown;
        context: { activeReviewLeases: Array<{ leaseId: string; focus: string; actorId: string }> };
      };
      return {
        caughtMessage,
        concurrentLeaseId,
        codeEligibilityCalls,
        leases,
        snapshot,
      };
    });

    expect(result.codeEligibilityCalls).toBe(2);
    expect(result.caughtMessage).toMatch(/already finalized/i);
    expect(result.concurrentLeaseId).toBeTruthy();
    expect(result.leases).toHaveLength(1);
    expect(result.leases[0]).toMatchObject({
      lease_id: result.concurrentLeaseId,
      focus: "security",
      actor_id: reviewerB.actor.id,
      reviewed_sha: "sha-rbck-1",
    });
    expect(result.snapshot.context.activeReviewLeases).toHaveLength(1);
    expect(result.snapshot.context.activeReviewLeases[0]).toMatchObject({
      leaseId: result.concurrentLeaseId,
      focus: "security",
      actorId: reviewerB.actor.id,
    });
    expect(result.snapshot.value).toMatchObject({
      running: { lifecycle: { review: { in_review: "claimed" } } },
    });
  });

  it("normalizes reviewedSha consistently in submitReviewVerdict when untrimmed", async () => {
    const project = await seedProject({ key: "RLTRIM" });
    const builder = await seedActor({
      id: "builder-rl-trim",
      displayName: "Builder Trim",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewer = await seedActor({
      id: "reviewer-rl-trim",
      displayName: "Reviewer Trim",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const human = await seedActor({
      id: "human-rl-trim",
      displayName: "Human Trim",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Trimmed reviewedSha item",
      specMarkdown: "Spec",
      acceptanceCriteria: ["Done"],
      createdBy: human.actor.id,
    });
    const workLease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });
    await stub.submitForReview({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: workLease.fencingToken,
      summary: "Ready",
      filesChanged: ["src/app.ts"],
    });
    await stub.claimReview({
      workItemId: item.id,
      actorId: reviewer.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-trim-1",
    });

    const verdictRes = await stub.submitReviewVerdict({
      workItemId: item.id,
      actorId: human.actor.id,
      actorRole: "human",
      focus: "code",
      verdict: "pass",
      reviewedSha: "  sha-trim-1  ",
    });
    expect(verdictRes.verdict.reviewedSha).toBe("sha-trim-1");

    const doState = await runInDurableObject(stub, async (_instance, state) => {
      const leases = state.storage.sql
        .exec("SELECT lease_id FROM review_leases WHERE work_item_id = ?", item.id)
        .toArray();
      const row = state.storage.sql
        .exec("SELECT snapshot_json FROM work_item_state WHERE work_item_id = ?", item.id)
        .one() as { snapshot_json: string };
      const snapshot = JSON.parse(row.snapshot_json) as {
        value: unknown;
        context: { activeReviewLeases: Array<unknown> };
      };
      return { leases, snapshot };
    });
    expect(doState.leases).toHaveLength(0);
    expect(doState.snapshot.context.activeReviewLeases).toEqual([]);
    expect(doState.snapshot.value).toMatchObject({
      running: { lifecycle: { review: { in_review: "unclaimed" } } },
    });

    const d1LeaseCount = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM review_leases WHERE work_item_id = ?"
    )
      .bind(item.id)
      .first<{ cnt: number }>();
    expect(d1LeaseCount?.cnt).toBe(0);

    const d1Verdict = await env.DB.prepare(
      "SELECT reviewed_sha FROM review_verdicts WHERE id = ?"
    )
      .bind(verdictRes.verdict.id)
      .first<{ reviewed_sha: string }>();
    expect(d1Verdict?.reviewed_sha).toBe("sha-trim-1");

    const eventRow = await env.DB.prepare(
      "SELECT payload_json FROM project_events WHERE work_item_id = ? AND event_type = 'review_verdict_recorded' ORDER BY seq DESC LIMIT 1"
    )
      .bind(item.id)
      .first<{ payload_json: string }>();
    const eventPayload = JSON.parse(eventRow?.payload_json ?? "{}") as { reviewedSha?: string };
    expect(eventPayload.reviewedSha).toBe("sha-trim-1");
  });

  it("returns active unexpired reviewLeases from updateWorkItem on both D1 read-back and fallback paths", async () => {
    const project = await seedProject({ key: "RLUPD" });
    const builder = await seedActor({
      id: "builder-rl-upd",
      displayName: "Builder Update",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewerA = await seedActor({
      id: "reviewer-rl-upd-a",
      displayName: "Reviewer Update A",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const reviewerB = await seedActor({
      id: "reviewer-rl-upd-b",
      displayName: "Reviewer Update B",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const human = await seedActor({
      id: "human-rl-upd",
      displayName: "Human Update",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Update projection item",
      specMarkdown: "Spec",
      acceptanceCriteria: ["Done"],
      createdBy: human.actor.id,
    });
    const workLease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });
    await stub.submitForReview({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: workLease.fencingToken,
      summary: "Ready",
      filesChanged: ["src/app.ts"],
    });

    const activeLease = await stub.claimReview({
      workItemId: item.id,
      actorId: reviewerA.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-upd-1",
    });
    const expiredLease = await stub.claimReview({
      workItemId: item.id,
      actorId: reviewerB.actor.id,
      actorRole: "reviewer_agent",
      focus: "security",
      reviewedSha: "sha-upd-1",
    });

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE review_leases SET expires_at_ms = ? WHERE lease_id = ?",
        Date.now() - 10_000,
        expiredLease.leaseId
      );
    });

    const normalUpdated = await stub.updateWorkItem({
      workItemId: item.id,
      actorId: human.actor.id,
      actorRole: "human",
      priority: 2,
    });
    expect(normalUpdated.reviewLeases).toEqual([
      {
        leaseId: activeLease.leaseId,
        workItemId: item.id,
        focus: "code",
        reviewedSha: "sha-upd-1",
        actorId: reviewerA.actor.id,
        expiresAt: activeLease.expiresAt,
      },
    ]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const fallbackUpdated = await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as { env: Env };
        const origPrepare = holder.env.DB.prepare.bind(holder.env.DB);
        holder.env.DB.prepare = ((query: string) => {
          const stmt = origPrepare(query);
          const origBind = stmt.bind.bind(stmt);
          stmt.bind = (...values: unknown[]) => {
            const bound = origBind(...values);
            if (query.includes("SELECT * FROM work_items WHERE id = ?")) {
              bound.first = async () => {
                throw new Error("simulated post-sync read failure");
              };
            }
            return bound;
          };
          return stmt;
        }) as Env["DB"]["prepare"];
        try {
          return await instance.updateWorkItem({
            workItemId: item.id,
            actorId: human.actor.id,
            actorRole: "human",
            priority: 3,
          });
        } finally {
          holder.env.DB.prepare = origPrepare;
        }
      });

      expect(fallbackUpdated.priority).toBe(3);
      expect(fallbackUpdated.reviewLeases).toEqual([
        {
          leaseId: activeLease.leaseId,
          workItemId: item.id,
          focus: "code",
          reviewedSha: "sha-upd-1",
          actorId: reviewerA.actor.id,
          expiresAt: activeLease.expiresAt,
        },
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("emits work_item_transitioned for updateWorkItem, unlocked dependents, and removeDependency", async () => {
    const project = await seedProject({ key: "TRAJ" });
    const human = await seedActor({
      id: "human-traj",
      displayName: "Human Traj",
      role: "human",
      scopes: ["*"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const blocker = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Blocker item",
      specMarkdown: "spec",
      acceptanceCriteria: ["done"],
      createdBy: human.actor.id,
      status: "ready",
    });
    const childA = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Unlocked via merge",
      specMarkdown: "spec",
      acceptanceCriteria: ["done"],
      createdBy: human.actor.id,
      status: "ready",
    });
    const childB = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Unlocked via removeDependency",
      specMarkdown: "spec",
      acceptanceCriteria: ["done"],
      createdBy: human.actor.id,
      status: "ready",
    });

    await stub.addDependency(blocker.id, childA.id);
    await stub.addDependency(blocker.id, childB.id);

    // Metadata-only update must NOT emit work_item_transitioned.
    await stub.updateWorkItem({
      workItemId: blocker.id,
      actorId: human.actor.id,
      actorRole: "human",
      priority: 1,
    });
    const metaEvents = await env.DB.prepare(
      `SELECT event_type, payload_json FROM project_events
       WHERE project_id = ? AND work_item_id = ? AND event_type = 'work_item_transitioned'`
    )
      .bind(project.id, blocker.id)
      .all<{ event_type: string; payload_json: string }>();
    expect(metaEvents.results).toHaveLength(0);

    // Removing dependency unlocks childB and emits work_item_transitioned.
    const removed = await stub.removeDependency(blocker.id, childB.id);
    expect(removed.unlocked).toBe(true);
    const childBTransition = await env.DB.prepare(
      `SELECT payload_json FROM project_events
       WHERE project_id = ? AND work_item_id = ? AND event_type = 'work_item_transitioned'
       ORDER BY seq DESC LIMIT 1`
    )
      .bind(project.id, childB.id)
      .first<{ payload_json: string }>();
    expect(childBTransition).not.toBeNull();
    expect(JSON.parse(childBTransition?.payload_json ?? "{}")).toMatchObject({
      kind: "work_item_transitioned",
      fromStatus: "blocked",
      toStatus: "ready",
      reason: "dependency_removed",
    });

    // Status update emits work_item_transitioned on blocker.
    await stub.updateWorkItem({
      workItemId: blocker.id,
      actorId: human.actor.id,
      actorRole: "human",
      status: "backlog",
    });
    const blockerStatusChange = await env.DB.prepare(
      `SELECT payload_json FROM project_events
       WHERE project_id = ? AND work_item_id = ? AND event_type = 'work_item_transitioned'
       ORDER BY seq DESC LIMIT 1`
    )
      .bind(project.id, blocker.id)
      .first<{ payload_json: string }>();
    expect(blockerStatusChange).not.toBeNull();
    expect(JSON.parse(blockerStatusChange?.payload_json ?? "{}")).toMatchObject({
      kind: "work_item_transitioned",
      fromStatus: "ready",
      toStatus: "backlog",
      reason: "work_item_updated",
    });

    // Merging blocker unlocks childA and emits work_item_transitioned (blocked -> ready).
    const merged = await stub.markMergedAndUnlock({
      workItemId: blocker.id,
      prNumber: 901,
      mergedAt: new Date().toISOString(),
    });
    expect(merged.unlockedWorkItemIds).toEqual([childA.id]);
    const childATransition = await env.DB.prepare(
      `SELECT payload_json FROM project_events
       WHERE project_id = ? AND work_item_id = ? AND event_type = 'work_item_transitioned'
       ORDER BY seq DESC LIMIT 1`
    )
      .bind(project.id, childA.id)
      .first<{ payload_json: string }>();
    expect(childATransition).not.toBeNull();
    expect(JSON.parse(childATransition?.payload_json ?? "{}")).toMatchObject({
      kind: "work_item_transitioned",
      fromStatus: "blocked",
      toStatus: "ready",
      reason: "dependency_unlocked",
    });
  });

  it("stores an optional UPDATE_STATUS reason and rejects a reason without a status change", async () => {
    const project = await seedProject({ key: "REASON" });
    const human = await seedActor({
      id: "human-reason",
      displayName: "Human Reason",
      role: "human",
      scopes: ["*"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Reasoned move",
      specMarkdown: "spec",
      acceptanceCriteria: ["done"],
      createdBy: human.actor.id,
      status: "ready",
    });

    const withReason = await stub.updateWorkItem({
      workItemId: item.id,
      actorId: human.actor.id,
      actorRole: "human",
      status: "backlog",
      expectedStatus: "ready",
      reason: "operator note",
    });
    expect(withReason.status).toBe("backlog");

    const reasonedEvent = await env.DB.prepare(
      `SELECT payload_json FROM project_events
       WHERE project_id = ? AND work_item_id = ? AND event_type = 'work_item_transitioned'
       ORDER BY seq DESC LIMIT 1`
    )
      .bind(project.id, item.id)
      .first<{ payload_json: string }>();
    expect(JSON.parse(reasonedEvent?.payload_json ?? "{}")).toMatchObject({
      kind: "work_item_transitioned",
      fromStatus: "ready",
      toStatus: "backlog",
      reason: "operator note",
    });
    const reasonedSnapshot = await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec("SELECT snapshot_json FROM work_item_state WHERE work_item_id = ?", item.id)
        .one() as { snapshot_json: string };
      return JSON.parse(row.snapshot_json) as { context: { lastTransitionReason: string | null } };
    });
    expect(reasonedSnapshot.context.lastTransitionReason).toBe("operator note");

    await stub.updateWorkItem({
      workItemId: item.id,
      actorId: human.actor.id,
      actorRole: "human",
      status: "blocked",
      expectedStatus: "backlog",
    });
    const omittedEvent = await env.DB.prepare(
      `SELECT payload_json FROM project_events
       WHERE project_id = ? AND work_item_id = ? AND event_type = 'work_item_transitioned'
       ORDER BY seq DESC LIMIT 1`
    )
      .bind(project.id, item.id)
      .first<{ payload_json: string }>();
    expect(JSON.parse(omittedEvent?.payload_json ?? "{}")).toMatchObject({
      fromStatus: "backlog",
      toStatus: "blocked",
      reason: "work_item_updated",
    });
    const omittedSnapshot = await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec("SELECT snapshot_json FROM work_item_state WHERE work_item_id = ?", item.id)
        .one() as { snapshot_json: string };
      return JSON.parse(row.snapshot_json) as { context: { lastTransitionReason: string | null } };
    });
    expect(omittedSnapshot.context.lastTransitionReason).toBeNull();

    const specItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Approve with reason",
      specMarkdown: "spec",
      acceptanceCriteria: ["done"],
      createdBy: human.actor.id,
      status: "awaiting_spec_approval",
    });
    const approved = await stub.updateWorkItem({
      workItemId: specItem.id,
      actorId: human.actor.id,
      actorRole: "human",
      status: "ready",
      expectedStatus: "awaiting_spec_approval",
      reason: "spec looks good",
    });
    expect(approved.status).toBe("ready");
    const approvedEvent = await env.DB.prepare(
      `SELECT payload_json FROM project_events
       WHERE project_id = ? AND work_item_id = ? AND event_type = 'work_item_transitioned'
       ORDER BY seq DESC LIMIT 1`
    )
      .bind(project.id, specItem.id)
      .first<{ payload_json: string }>();
    expect(JSON.parse(approvedEvent?.payload_json ?? "{}")).toMatchObject({
      fromStatus: "awaiting_spec_approval",
      toStatus: "ready",
      reason: "spec looks good",
    });

    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: human.actor.id,
        actorRole: "human",
        reason: "metadata only",
        priority: 2,
      }),
      /reason requires a status change/
    );
    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: human.actor.id,
        actorRole: "human",
        status: "blocked",
        expectedStatus: "blocked",
        reason: "same status",
      }),
      /reason requires a status change/
    );
    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: human.actor.id,
        actorRole: "human",
        specChangeReason: "Clarify the spec",
        reason: "also a reason",
      }),
      /reason cannot be combined with specChangeReason/
    );
  });

  it("returns chronological lifecycle-only trajectoryEvents unaffected by >100 noisy events", async () => {
    const project = await seedProject({ key: "NOISE" });
    const human = await seedActor({
      id: "human-noise",
      displayName: "Human Noise",
      role: "human",
      scopes: ["*"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Busy item",
      specMarkdown: "spec",
      acceptanceCriteria: ["done"],
      createdBy: human.actor.id,
      status: "ready",
    });

    await stub.updateWorkItem({
      workItemId: item.id,
      actorId: human.actor.id,
      actorRole: "human",
      status: "backlog",
    });

    // Insert >100 noisy non-trajectory events so `events` (LIMIT 100 DESC) evicts work_item_created.
    const statements = Array.from({ length: 120 }, (_, i) => {
      const seq = 10_000 + i;
      const eventType = i % 2 === 0 ? "worker_event" : "lease_renewed";
      return env.DB.prepare(
        `INSERT INTO project_events (
          project_id, seq, lane, source, work_item_id, event_type, event_line, payload_json, created_at
        ) VALUES (?, ?, NULL, 'worker', ?, ?, ?, '{}', ?)`
      ).bind(
        project.id,
        seq,
        item.id,
        eventType,
        `${eventType} ${i}`,
        new Date(Date.now() + i * 1000).toISOString()
      );
    });
    await env.DB.batch(statements);

    const detail = await getWorkItemDetail(env.DB, item.id);
    expect(detail.events).toHaveLength(100);
    expect(detail.events.some((e) => e.eventType === "work_item_created")).toBe(false);

    expect(detail.trajectoryEvents.map((e) => e.eventType)).toEqual([
      "work_item_created",
      "work_item_transitioned",
      "work_item_updated",
    ]);
    for (let i = 1; i < detail.trajectoryEvents.length; i += 1) {
      const curr = detail.trajectoryEvents[i];
      const prev = detail.trajectoryEvents[i - 1];
      expect(curr?.seq).toBeGreaterThan(prev?.seq ?? -1);
    }
  });

  it("requires a human to approve autonomous specs and stores one specFeedback note", async () => {
    const project = await seedProject({ key: "SPECAPR" });
    const pm = await seedActor({
      id: "pm-spec-apr",
      displayName: "PM Spec",
      role: "triage_agent",
      scopes: ["tasks:write"],
    });
    const human = await seedActor({
      id: "human-spec-apr",
      displayName: "Human Spec",
      role: "human",
      scopes: ["*"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Spec approval item",
      specMarkdown: "Ship the gate",
      acceptanceCriteria: ["Human approves"],
      status: "backlog",
      createdBy: pm.actor.id,
    });
    await stub.updateWorkItem({
      workItemId: item.id,
      actorId: pm.actor.id,
      actorRole: "triage_agent",
      status: "specifying",
    });
    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: pm.actor.id,
        actorRole: "triage_agent",
        status: "ready",
      }),
      /Only a human actor can move a work item from 'specifying' to 'ready'/
    );
    const submitted = await stub.updateWorkItem({
      workItemId: item.id,
      actorId: pm.actor.id,
      actorRole: "triage_agent",
      status: "awaiting_spec_approval",
    });
    expect(submitted.status).toBe("awaiting_spec_approval");
    expect(submitted.specFeedback).toBeNull();
    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: pm.actor.id,
        actorRole: "triage_agent",
        title: "Edited by PM",
      }),
      /Only a human actor can edit a work item while it is awaiting spec approval/
    );
    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: pm.actor.id,
        actorRole: "triage_agent",
        status: "ready",
      }),
      /Only a human actor can leave 'awaiting_spec_approval'/
    );
    const edited = await stub.updateWorkItem({
      workItemId: item.id,
      actorId: human.actor.id,
      actorRole: "human",
      title: "Spec approval item revised",
    });
    expect(edited.status).toBe("awaiting_spec_approval");
    expect(edited.title).toBe("Spec approval item revised");

    const blocker = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Unfinished blocker",
      specMarkdown: "Still open",
      acceptanceCriteria: ["Done later"],
      status: "backlog",
      createdBy: human.actor.id,
    });
    const dependency = await stub.addDependency(blocker.id, item.id);
    expect(dependency.blockedStatus).toBe("awaiting_spec_approval");
    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: human.actor.id,
        actorRole: "human",
        status: "ready",
      }),
      /Cannot approve a spec while unfinished blockers remain/
    );
    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: human.actor.id,
        actorRole: "human",
        specChangeReason: "   ",
      }),
      /Spec change feedback is required/
    );
    await expectRpcReject(
      stub.updateWorkItem({
        workItemId: item.id,
        actorId: human.actor.id,
        actorRole: "human",
        status: "backlog",
        specChangeReason: "Needs a clearer spec",
      }),
      /specChangeReason cannot be combined with a status update/
    );

    const returned = await stub.updateWorkItem({
      workItemId: item.id,
      actorId: human.actor.id,
      actorRole: "human",
      specChangeReason: "  Needs a clearer spec  ",
    });
    expect(returned.status).toBe("backlog");
    expect(returned.specFeedback).toBe("Needs a clearer spec");
    const stored = await env.DB.prepare("SELECT status, spec_feedback FROM work_items WHERE id = ?")
      .bind(item.id)
      .first<{ status: string; spec_feedback: string | null }>();
    expect(stored).toEqual({ status: "backlog", spec_feedback: "Needs a clearer spec" });
    const readyWhileReturned = await listReadyTasks(env.DB, { projectId: project.id });
    expect(readyWhileReturned.map((entry) => entry.id)).not.toContain(item.id);

    const approvedItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Approvable spec",
      specMarkdown: "Complete spec",
      acceptanceCriteria: ["Claimable after approval"],
      status: "backlog",
      createdBy: pm.actor.id,
    });
    await stub.updateWorkItem({
      workItemId: approvedItem.id,
      actorId: pm.actor.id,
      actorRole: "triage_agent",
      status: "specifying",
    });
    await stub.updateWorkItem({
      workItemId: approvedItem.id,
      actorId: pm.actor.id,
      actorRole: "triage_agent",
      status: "awaiting_spec_approval",
    });
    const waiting = await listReadyTasks(env.DB, { projectId: project.id });
    expect(waiting.map((entry) => entry.id)).not.toContain(approvedItem.id);
    const approved = await stub.updateWorkItem({
      workItemId: approvedItem.id,
      actorId: human.actor.id,
      actorRole: "human",
      status: "ready",
    });
    expect(approved.status).toBe("ready");
    expect(approved.specFeedback).toBeNull();
    const readyAfter = await listReadyTasks(env.DB, { projectId: project.id });
    expect(readyAfter.map((entry) => entry.id)).toContain(approvedItem.id);
  });

  it("creates work items directly in awaiting_spec_approval with spec guards, blockers, and no worker pushes", async () => {
    const project = await seedProject({ key: "DIRECTSPEC" });
    const pm = await seedActor({
      id: "pm-direct-spec",
      displayName: "PM Direct Spec",
      role: "triage_agent",
      scopes: ["tasks:create", "tasks:read", "tasks:write"],
    });
    const human = await seedActor({
      id: "human-direct-spec",
      displayName: "Human Direct Spec",
      role: "human",
      scopes: ["*"],
    });
    const builder = await seedActor({
      id: "builder-direct-spec",
      displayName: "Builder Direct Spec",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    type WorkerSocketCapture = {
      ws: WebSocket;
      messages: unknown[];
    };
    const openWorker = async (url: string, token: string): Promise<WorkerSocketCapture> => {
      const res = await SELF.fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Upgrade: "websocket",
          Connection: "Upgrade",
        },
      });
      expect(res.status).toBe(101);
      const ws = res.webSocket;
      if (!ws) {
        throw new Error("Expected WebSocket upgrade response");
      }
      const messages: unknown[] = [];
      let wake: (() => void) | null = null;
      ws.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          messages.push(JSON.parse(event.data));
        }
        wake?.();
      });
      ws.accept();
      const deadline = Date.now() + 2000;
      while (
        !messages.some(
          (message) =>
            WorkerServerToClientMessageSchema.safeParse(message).success &&
            WorkerServerToClientMessageSchema.parse(message).kind === "worker_registered"
        )
      ) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for worker_registered");
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 25);
        });
      }
      return { ws, messages };
    };

    const buildWorker = await openWorker(
      `https://example.com/ws/projects/${project.id}/worker?clientId=direct-spec-builder&name=DirectBuilder&role=builder&lane=platform&runtime=claude`,
      builder.token
    );
    const pmWorker = await openWorker(
      `https://example.com/ws/projects/${project.id}/worker?clientId=direct-spec-pm&name=DirectPM&role=triage&lane=platform&runtime=claude`,
      pm.token
    );

    try {
      const createRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/work-items`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${pm.token}`,
          },
          body: JSON.stringify({
            type: "feature",
            title: "Direct spec approval item",
            specMarkdown: "Complete spec ready for human sign-off",
            acceptanceCriteria: ["Human reviews the spec"],
            status: "awaiting_spec_approval",
            lane: "platform",
          }),
        }
      );
      expect(createRes.status).toBe(201);
      const createdBody = z
        .object({ workItem: z.object({ id: z.string(), status: z.string() }) })
        .parse(await createRes.json());
      expect(createdBody.workItem.status).toBe("awaiting_spec_approval");
      const createdId = createdBody.workItem.id;

      const d1Row = await env.DB.prepare("SELECT status FROM work_items WHERE id = ?")
        .bind(createdId)
        .first<{ status: string }>();
      expect(d1Row?.status).toBe("awaiting_spec_approval");
      const doRow = await runInDurableObject(stub, (_instance, state) =>
        z
          .object({ status: z.string() })
          .parse(
            state.storage.sql
              .exec("SELECT status FROM work_item_state WHERE work_item_id = ?", createdId)
              .toArray()[0]
          )
      );
      expect(doRow.status).toBe("awaiting_spec_approval");

      const inbox = await getApprovalInbox(env.DB, project.id);
      expect(inbox.awaitingSpecApprovalItems.map((item) => item.id)).toContain(createdId);
      expect(
        (await listReadyTasks(env.DB, { projectId: project.id })).map((item) => item.id)
      ).not.toContain(createdId);
      expect(
        (await listBacklogTasks(env.DB, { projectId: project.id })).map((item) => item.id)
      ).not.toContain(createdId);

      const humanCreated = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "Human direct spec approval item",
        specMarkdown: "Human-provided complete spec",
        acceptanceCriteria: ["Human approves"],
        status: "awaiting_spec_approval",
        lane: "platform",
        createdBy: human.actor.id,
      });
      expect(humanCreated.status).toBe("awaiting_spec_approval");

      await expectRpcReject(
        stub.registerWorkItem({
          projectId: project.id,
          projectKey: project.key,
          type: "feature",
          title: "Missing spec",
          specMarkdown: "   ",
          acceptanceCriteria: ["Has criterion"],
          status: "awaiting_spec_approval",
          createdBy: pm.actor.id,
        }),
        /created as awaiting_spec_approval; create it as backlog or specifying instead/
      );
      await expectRpcReject(
        stub.registerWorkItem({
          projectId: project.id,
          projectKey: project.key,
          type: "feature",
          title: "Missing criteria",
          specMarkdown: "Complete spec",
          acceptanceCriteria: [],
          status: "awaiting_spec_approval",
          createdBy: human.actor.id,
        }),
        /created as awaiting_spec_approval; create it as backlog or specifying instead/
      );

      const blocker = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "chore",
        title: "Unfinished blocker for direct spec",
        specMarkdown: "Still running",
        acceptanceCriteria: ["Eventually done"],
        status: "backlog",
        createdBy: human.actor.id,
      });
      const withBlocker = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "Direct spec with unfinished blocker",
        specMarkdown: "Spec should stay awaiting approval",
        acceptanceCriteria: ["Blocked until done"],
        status: "awaiting_spec_approval",
        blockerIds: [blocker.id],
        createdBy: pm.actor.id,
      });
      expect(withBlocker.status).toBe("awaiting_spec_approval");
      await expectRpcReject(
        stub.updateWorkItem({
          workItemId: withBlocker.id,
          actorId: human.actor.id,
          actorRole: "human",
          status: "ready",
        }),
        /Cannot approve a spec while unfinished blockers remain/
      );

      await new Promise((resolve) => setTimeout(resolve, 150));
      for (const socket of [buildWorker, pmWorker]) {
        const pushesForCreated = socket.messages.flatMap((message) => {
          const parsed = WorkerServerToClientMessageSchema.safeParse(message);
          if (!parsed.success) {
            return [];
          }
          if (parsed.data.kind === "ticket_ready") {
            return parsed.data.ticket.workItemId === createdId ? [parsed.data.kind] : [];
          }
          if (parsed.data.kind === "backlog_ready") {
            return parsed.data.ticket.workItemId === createdId ? [parsed.data.kind] : [];
          }
          return [];
        });
        expect(pushesForCreated).toEqual([]);
      }
    } finally {
      buildWorker.ws.close(1000, "done");
      pmWorker.ws.close(1000, "done");
    }
  });

  it("guards transitionFromWebhook with expectedStatus and inserts review findings atomically", async () => {
    const project = await seedProject({ key: "WHFIND" });
    const human = await seedActor({
      id: "whfind-human",
      displayName: "Webhook Human",
      role: "human",
      scopes: ["tasks:read", "tasks:write", "approvals:decide"],
    });
    const builder = await seedActor({
      id: "whfind-builder",
      displayName: "Webhook Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reviewer = await seedActor({
      id: "whfind-reviewer",
      displayName: "Webhook Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const countFindings = async (workItemId: string) => {
      const row = z
        .object({ cnt: z.number() })
        .parse(
          await env.DB.prepare(
            "SELECT COUNT(*) AS cnt FROM review_findings WHERE work_item_id = ?"
          )
            .bind(workItemId)
            .first()
        );
      return row.cnt;
    };

    const moveToInReview = async (title: string, budget?: { maxFixRounds: number }) => {
      const item = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "bug",
        title,
        specMarkdown: "CI finding atomicity",
        acceptanceCriteria: ["No orphaned findings"],
        createdBy: human.actor.id,
        ...(budget ? { budget } : {}),
      });
      const lease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });
      const submitted = await stub.submitForReview({
        workItemId: item.id,
        actorId: builder.actor.id,
        fencingToken: lease.fencingToken,
        summary: "Ready for CI",
        filesChanged: ["src/workflows/reconcile.ts"],
      });
      expect(submitted.status).toBe("in_review");
      return item;
    };

    const finding = {
      id: "ci-deterministic-finding",
      actorId: "github-ci",
      verdict: "changes_requested" as const,
      severity: "error" as const,
      body: "CI check failed",
      createdAt: "2026-12-31T15:00:00.000Z",
    };

    const successItem = await moveToInReview("Successful CI finding");
    const transitioned = await stub.transitionFromWebhook({
      workItemId: successItem.id,
      expectedStatus: "in_review",
      toStatus: "changes_requested",
      reason: "CI check failed",
      incrementFixRound: true,
      reviewFinding: finding,
    });
    expect(transitioned.status).toBe("changes_requested");
    const afterSuccess = await getWorkItemById(env.DB, successItem.id);
    expect(afterSuccess.status).toBe("changes_requested");
    expect(afterSuccess.fixRoundsUsed).toBe(1);
    const inserted = ReviewFindingRowSchema.parse(
      await env.DB.prepare("SELECT * FROM review_findings WHERE work_item_id = ?")
        .bind(successItem.id)
        .first()
    );
    expect(inserted.id).toBe(finding.id);
    expect(inserted.actor_id).toBe("github-ci");
    expect(inserted.verdict).toBe("changes_requested");
    expect(inserted.severity).toBe("error");
    expect(inserted.body).toBe("CI check failed");
    expect(inserted.is_resolved).toBe(0);
    expect(inserted.created_at).toBe(finding.createdAt);

    await stub.transitionFromWebhook({
      workItemId: successItem.id,
      expectedStatus: "changes_requested",
      toStatus: "changes_requested",
      reason: "Replay the same CI finding",
      reviewFinding: finding,
    });
    expect(await countFindings(successItem.id)).toBe(1);
    expect((await getWorkItemById(env.DB, successItem.id)).fixRoundsUsed).toBe(1);

    const selfItem = await moveToInReview("Already changes requested");
    await stub.transitionFromWebhook({
      workItemId: selfItem.id,
      toStatus: "changes_requested",
      reason: "Review requested changes",
      incrementFixRound: true,
    });
    expect((await getWorkItemById(env.DB, selfItem.id)).fixRoundsUsed).toBe(1);
    await expectRpcReject(
      stub.transitionFromWebhook({
        workItemId: selfItem.id,
        expectedStatus: "in_review",
        toStatus: "changes_requested",
        reason: "Stale CI failure",
        incrementFixRound: true,
        reviewFinding: { ...finding, id: "ci-should-not-insert-self" },
      }),
      /CONFLICT/
    );
    expect((await getWorkItemById(env.DB, selfItem.id)).fixRoundsUsed).toBe(1);
    expect(await countFindings(selfItem.id)).toBe(0);

    const approvalItem = await moveToInReview("Awaiting approval");
    const reviewLease = await stub.claimReview({
      workItemId: approvalItem.id,
      actorId: reviewer.actor.id,
      actorRole: "reviewer_agent",
      focus: "code",
      reviewedSha: "sha-approval",
    });
    await stub.requestHumanApproval({
      workItemId: approvalItem.id,
      actorId: reviewer.actor.id,
      actorRole: "reviewer_agent",
      gateType: "production_action",
      reason: "Needs a human",
      reviewLeaseId: reviewLease.leaseId,
    });
    const pendingBefore = ApprovalGateRowSchema.parse(
      await env.DB.prepare(
        "SELECT * FROM approval_gates WHERE work_item_id = ? AND status = 'pending'"
      )
        .bind(approvalItem.id)
        .first()
    );
    await expectRpcReject(
      stub.transitionFromWebhook({
        workItemId: approvalItem.id,
        expectedStatus: "in_review",
        toStatus: "changes_requested",
        reason: "Stale CI should not supersede the gate",
        incrementFixRound: true,
        reviewFinding: { ...finding, id: "ci-should-not-supersede" },
      }),
      /CONFLICT/
    );
    expect((await getWorkItemById(env.DB, approvalItem.id)).status).toBe(
      "awaiting_human_approval"
    );
    expect((await getWorkItemById(env.DB, approvalItem.id)).fixRoundsUsed).toBe(0);
    const pendingAfter = ApprovalGateRowSchema.parse(
      await env.DB.prepare("SELECT * FROM approval_gates WHERE id = ?")
        .bind(pendingBefore.id)
        .first()
    );
    expect(pendingAfter.status).toBe("pending");
    expect(pendingAfter.decided_by).toBeNull();
    expect(await countFindings(approvalItem.id)).toBe(0);

    const approvalItemRow = await getWorkItemById(env.DB, approvalItem.id);
    const approvalInbox = await getApprovalInbox(env.DB, project.id);
    const inboxGate = approvalInbox.pendingGates.find((gate) => gate.id === pendingBefore.id);
    expect(inboxGate?.workItemPriority).toBe(approvalItemRow.priority);
    expect(inboxGate?.workItemUpdatedAt).toBe(approvalItemRow.updatedAt);

    const doneItem = await moveToInReview("Already done");
    await stub.markMergedAndUnlock({
      workItemId: doneItem.id,
      prNumber: 94,
      mergedAt: "2026-12-31T15:01:00.000Z",
    });
    expect((await getWorkItemById(env.DB, doneItem.id)).status).toBe("done");
    await expectRpcReject(
      stub.transitionFromWebhook({
        workItemId: doneItem.id,
        expectedStatus: "in_review",
        toStatus: "changes_requested",
        reason: "Stale CI after merge",
        incrementFixRound: true,
        reviewFinding: { ...finding, id: "ci-should-not-insert-done" },
      }),
      /CONFLICT/
    );
    expect((await getWorkItemById(env.DB, doneItem.id)).status).toBe("done");
    expect((await getWorkItemById(env.DB, doneItem.id)).fixRoundsUsed).toBe(0);
    expect(await countFindings(doneItem.id)).toBe(0);

    const invalidItem = await moveToInReview("Invalid webhook target");
    await expectRpcReject(
      stub.transitionFromWebhook({
        workItemId: invalidItem.id,
        expectedStatus: "in_review",
        toStatus: "blocked",
        reason: "Not a legal CI transition",
        reviewFinding: { ...finding, id: "ci-should-not-insert-invalid" },
      }),
      /INVALID_TRANSITION/
    );
    expect((await getWorkItemById(env.DB, invalidItem.id)).status).toBe("in_review");
    expect(await countFindings(invalidItem.id)).toBe(0);

    const quarantineItem = await moveToInReview("Exhausted fix rounds", { maxFixRounds: 1 });
    const quarantined = await stub.transitionFromWebhook({
      workItemId: quarantineItem.id,
      expectedStatus: "in_review",
      toStatus: "changes_requested",
      reason: "CI failed on the last fix round",
      incrementFixRound: true,
      reviewFinding: { ...finding, id: "ci-quarantine-finding" },
    });
    expect(quarantined.status).toBe("quarantined");
    expect((await getWorkItemById(env.DB, quarantineItem.id)).fixRoundsUsed).toBe(1);
    expect(await countFindings(quarantineItem.id)).toBe(1);
  });
});
