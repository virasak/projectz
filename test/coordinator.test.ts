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
});
