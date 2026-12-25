import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { addProjectRepository } from "../src/services/work-items";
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

    await expect(
      stub.recordReviewFinding({
        workItemId: item.id,
        actorId: reviewer.actor.id,
        actorRole: "reviewer_agent",
        verdict: "changes_requested",
        severity: "warning",
        body: "Needs PR link and trust boundary verification",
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
});
