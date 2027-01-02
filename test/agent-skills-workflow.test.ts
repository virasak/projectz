import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../src/api/routes";
import {
  McpAckRoleMessageOutputSchema,
  McpClaimTaskOutputSchema,
  McpCreateWorkItemOutputSchema,
  McpGetBootReportOutputSchema,
  McpListReadyTasksOutputSchema,
  McpPauseForExternalOutputSchema,
  McpPollLaneEventsOutputSchema,
  McpResumeFromExternalOutputSchema,
  McpSearchWorkItemsOutputSchema,
  McpSendRoleMessageOutputSchema,
  McpSubmitReviewVerdictOutputSchema,
  McpTaskContextOutputSchema,
  McpUpdateWorkItemOutputSchema,
  WorkItemMediaOutputSchema,
} from "../src/domain/schemas";
import { addProjectRepository, getWorkItemById } from "../src/services/work-items";
import { upsertProjectVcsSettings } from "../src/vcs/settings";
import { reconcileVcsEvent } from "../src/workflows/reconcile";
import { applyTestMigrations, callMcp, parseJsonResponse, seedActor, seedProject } from "./helpers";

const ToolCallResultSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
    })
  ),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});

async function callMcpTool<T>(
  name: string,
  args: Record<string, unknown>,
  outputSchema: z.ZodType<T>,
  token: string
): Promise<T> {
  const res = await callMcp("tools/call", { name, arguments: args }, { token });
  expect(res.status).toBe(200);
  expect(res.body.error).toBeUndefined();
  const parsed = ToolCallResultSchema.parse(res.body.result);
  expect(parsed.isError).not.toBe(true);
  return outputSchema.parse(parsed.structuredContent);
}

describe("Agent Skills Workflow Integration (Phases 1-3)", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("enforces SHA-deduped submit_review_verdict, advisory/error 0-round cost, actor separation, and context fields", async () => {
    const project = await seedProject({
      key: "REV",
      defaultBudget: { maxAttempts: 3, maxFixRounds: 2, maxAgentTurns: 50, maxCostUsd: 5 },
      trustBoundaryGlobs: ["src/auth/**"],
    });
    const builder = await seedActor({
      id: "rev-builder",
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "tasks:create", "reviews:write"],
    });
    const reviewer = await seedActor({
      id: "rev-reviewer",
      displayName: "Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });

    const created = await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "feature",
        title: "Review verdict feature",
        specMarkdown: "Implement guarded review verdicts",
        acceptanceCriteria: ["Passes all gates"],
        lane: "backend",
      },
      McpCreateWorkItemOutputSchema,
      builder.token
    );

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const lease1 = await stub.claimTask({ workItemId: created.id, actorId: builder.actor.id });
    await stub.submitForReview({
      workItemId: created.id,
      actorId: builder.actor.id,
      fencingToken: lease1.fencingToken,
      summary: "First submission",
      filesChanged: ["src/index.ts"],
    });

    const actorSepCall = await callMcp(
      "tools/call",
      {
        name: "submit_review_verdict",
        arguments: {
          workItemId: created.id,
          verdict: "pass",
          reviewedSha: "sha1111111111111111",
        },
      },
      { token: builder.token }
    );
    const actorSepParsed = ToolCallResultSchema.parse(actorSepCall.body.result);
    expect(actorSepParsed.isError).toBe(true);
    expect(actorSepParsed.content[0]?.text).toContain("ACTOR_SEPARATION_VIOLATION");

    const secLease = await stub.claimReview({
      workItemId: created.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      focus: "security",
      reviewedSha: "sha1111111111111111",
    });
    const errorVerdict = await callMcpTool(
      "submit_review_verdict",
      {
        workItemId: created.id,
        focus: "security",
        verdict: "error",
        reviewedSha: "sha1111111111111111",
        errorMessage: "Provider timeout",
        reviewLeaseId: secLease.leaseId,
      },
      McpSubmitReviewVerdictOutputSchema,
      reviewer.token
    );
    expect(errorVerdict.status).toBe("in_review");
    expect(errorVerdict.fixRoundsUsed).toBe(0);

    const styleLease = await stub.claimReview({
      workItemId: created.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      focus: "style",
      reviewedSha: "sha1111111111111111",
    });
    const advisoryBlock = await callMcpTool(
      "submit_review_verdict",
      {
        workItemId: created.id,
        focus: "style",
        isAdvisory: true,
        verdict: "block",
        reviewedSha: "sha1111111111111111",
        summary: "Minor style nit",
        findings: [{ body: "Consider renaming variable", ruleName: "naming" }],
        reviewLeaseId: styleLease.leaseId,
      },
      McpSubmitReviewVerdictOutputSchema,
      reviewer.token
    );
    expect(advisoryBlock.status).toBe("in_review");
    expect(advisoryBlock.fixRoundsUsed).toBe(0);

    const codeLease1 = await stub.claimReview({
      workItemId: created.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      focus: "code",
      reviewedSha: "sha1111111111111111",
    });
    const blockSha1Code = await callMcpTool(
      "submit_review_verdict",
      {
        workItemId: created.id,
        focus: "code",
        verdict: "block",
        reviewedSha: "sha1111111111111111",
        baseSha: "base000000000000",
        provider: "anthropic",
        model: "claude-sonnet",
        summary: "Missing null checks",
        findings: [
          {
            filePath: "src/index.ts",
            lineNumber: 12,
            severity: "error",
            ruleName: "null-safety",
            body: "Check null before deref",
          },
          {
            filePath: "src/index.ts",
            lineNumber: 24,
            severity: "critical",
            ruleName: "error-handling",
            body: "Handle error path",
          },
        ],
        reviewLeaseId: codeLease1.leaseId,
      },
      McpSubmitReviewVerdictOutputSchema,
      reviewer.token
    );
    expect(blockSha1Code.status).toBe("changes_requested");
    expect(blockSha1Code.fixRoundsUsed).toBe(1);
    expect(blockSha1Code.findingIds).toHaveLength(2);

    const blockSha1Sec = await callMcpTool(
      "submit_review_verdict",
      {
        workItemId: created.id,
        focus: "security",
        verdict: "block",
        reviewedSha: "sha1111111111111111",
        summary: "Security finding on same SHA",
        findings: [{ ruleName: "input-validation", body: "Validate input" }],
      },
      McpSubmitReviewVerdictOutputSchema,
      reviewer.token
    );
    expect(blockSha1Sec.status).toBe("changes_requested");
    expect(blockSha1Sec.fixRoundsUsed).toBe(1);

    const ctxBeforeFix = await callMcpTool(
      "get_task_context",
      { workItemId: created.id },
      McpTaskContextOutputSchema,
      builder.token
    );
    expect(ctxBeforeFix.lastReviewedSha).toBe("sha1111111111111111");
    expect(ctxBeforeFix.reviewVerdicts.length).toBe(4);
    expect(ctxBeforeFix.openBlockers.length).toBeGreaterThanOrEqual(3);

    const lease2 = await stub.claimTask({ workItemId: created.id, actorId: builder.actor.id });
    await stub.submitForReview({
      workItemId: created.id,
      actorId: builder.actor.id,
      fencingToken: lease2.fencingToken,
      summary: "Second submission",
      filesChanged: ["src/index.ts"],
    });

    const codeLease2 = await stub.claimReview({
      workItemId: created.id,
      actorId: reviewer.actor.id,
      actorRole: reviewer.actor.role,
      focus: "code",
      reviewedSha: "sha2222222222222222",
    });
    const blockSha2 = await callMcpTool(
      "submit_review_verdict",
      {
        workItemId: created.id,
        focus: "code",
        verdict: "block",
        reviewedSha: "sha2222222222222222",
        summary: "Still failing on second SHA",
        findings: [{ body: "Regression introduced" }],
        reviewLeaseId: codeLease2.leaseId,
      },
      McpSubmitReviewVerdictOutputSchema,
      reviewer.token
    );
    expect(blockSha2.status).toBe("quarantined");
    expect(blockSha2.fixRoundsUsed).toBe(2);
  });

  it("pauses for external wait without consuming attempts and auto-resumes on GitHub check_suite completion", async () => {
    const project = await seedProject({ key: "WAIT" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "wait-repo",
      installationId: 77,
    });
    await upsertProjectVcsSettings(env, project.id, {
      provider: "github",
      enabled: true,
    });
    const builder = await seedActor({
      id: "wait-builder",
      displayName: "Wait Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "tasks:create"],
    });

    const created = await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "feature",
        title: "CI wait task",
        specMarkdown: "Wait on CI suite",
        acceptanceCriteria: ["Works"],
        lane: "infra",
      },
      McpCreateWorkItemOutputSchema,
      builder.token
    );

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const lease = await stub.claimTask({ workItemId: created.id, actorId: builder.actor.id });

    await env.DB.prepare(
      `INSERT INTO pull_request_links (
        id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
        pr_state, ci_status, verification_r2_key, last_synced_at
      ) VALUES ('pr-wait-1', ?, ?, 42, 'https://github.com/acme/wait-repo/pull/42', 'feat/wait-1', 'headsha999888777', 'open', 'pending', NULL, ?)`
    )
      .bind(created.id, repo.id, new Date().toISOString())
      .run();

    const paused = await callMcpTool(
      "pause_for_external",
      {
        workItemId: created.id,
        fencingToken: lease.fencingToken,
        externalRef: "pr:42",
        checkCommand: "gh pr checks 42",
        remainingWork: "Submit review after CI passes",
        gitHeadSha: "headsha999888777",
      },
      McpPauseForExternalOutputSchema,
      builder.token
    );
    expect(paused.status).toBe("awaiting_external");
    expect(paused.externalWait.externalRef).toBe("pr:42");

    const itemAfterPause = await getWorkItemById(env.DB, created.id);
    expect(itemAfterPause.status).toBe("awaiting_external");
    expect(itemAfterPause.attemptsUsed).toBe(0);
    expect(itemAfterPause.activeLeaseActorId).toBeNull();
    expect(itemAfterPause.externalWait?.externalRef).toBe("pr:42");

    const reconcileRes = await reconcileVcsEvent(env, {
      kind: "check_suite_event",
      projectId: project.id,
      provider: "github",
      deliveryId: "deliv-wait-ci-1",
      installationId: 77,
      owner: "acme",
      repo: "wait-repo",
      action: "completed",
      headSha: "headsha999888777",
      conclusion: "success",
      status: "completed",
      prNumbers: [42],
      appName: "GitHub Actions",
    });
    expect(reconcileRes.handled).toBe(true);
    expect(reconcileRes.status).toBe("ready");

    const itemAfterResume = await getWorkItemById(env.DB, created.id);
    expect(itemAfterResume.status).toBe("ready");
    expect(itemAfterResume.externalWait).toBeNull();

    const eventsPoll = await callMcpTool(
      "poll_lane_events",
      { projectId: project.id, roleId: "pm", lane: "infra", advanceCursor: false },
      McpPollLaneEventsOutputSchema,
      builder.token
    );
    expect(eventsPoll.eventLines).toContain(`worker:${created.itemKey} waiting pr:42`);
    expect(eventsPoll.eventLines).toContain(`pr:42 checks success headsha99`);
    expect(eventsPoll.eventLines).toContain(
      `worker:${created.itemKey} waiting-done pr:42 success`
    );
  });

  it("resumes awaiting_external items through resume_from_external without a fencing token", async () => {
    const project = await seedProject({ key: "RSM" });
    const builder = await seedActor({
      id: "resume-builder",
      displayName: "Resume Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "tasks:create"],
    });
    const reader = await seedActor({
      id: "resume-reader",
      displayName: "Resume Reader",
      role: "reviewer_agent",
      scopes: ["tasks:read"],
    });

    const created = await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "feature",
        title: "Resume external wait",
        specMarkdown: "Pause then resume",
        acceptanceCriteria: ["Resumes to ready"],
        lane: "platform",
      },
      McpCreateWorkItemOutputSchema,
      builder.token
    );

    const claim = await callMcpTool(
      "claim_task",
      { workItemId: created.id },
      McpClaimTaskOutputSchema,
      builder.token
    );

    const paused = await callMcpTool(
      "pause_for_external",
      {
        workItemId: created.id,
        fencingToken: claim.fencingToken,
        externalRef: "run:123",
        checkCommand: "gh run view 123",
        remainingWork: "Wait for the workflow",
      },
      McpPauseForExternalOutputSchema,
      builder.token
    );
    expect(paused.status).toBe("awaiting_external");

    const itemAfterPause = await getWorkItemById(env.DB, created.id);
    expect(itemAfterPause.attemptsUsed).toBe(0);
    expect(itemAfterPause.activeLeaseActorId).toBeNull();

    const resumed = await callMcpTool(
      "resume_from_external",
      {
        workItemId: created.id,
        outcome: "cleared",
        reason: "Stuck wait cleared by PM",
      },
      McpResumeFromExternalOutputSchema,
      builder.token
    );
    expect(resumed).toEqual({ status: "ready" });

    const itemAfterResume = await getWorkItemById(env.DB, created.id);
    expect(itemAfterResume.status).toBe("ready");
    expect(itemAfterResume.externalWait).toBeNull();
    expect(itemAfterResume.attemptsUsed).toBe(0);
    expect(itemAfterResume.activeLeaseActorId).toBeNull();

    const eventsPoll = await callMcpTool(
      "poll_lane_events",
      { projectId: project.id, roleId: "pm", lane: "platform", advanceCursor: false },
      McpPollLaneEventsOutputSchema,
      builder.token
    );
    expect(eventsPoll.eventLines).toContain(
      `worker:${created.itemKey} waiting-done run:123 cleared`
    );

    const forbiddenRes = await callMcp(
      "tools/call",
      { name: "resume_from_external", arguments: { workItemId: created.id } },
      { token: reader.token }
    );
    expect(forbiddenRes.status).toBe(200);
    const forbiddenCall = ToolCallResultSchema.parse(forbiddenRes.body.result);
    expect(forbiddenCall.isError).toBe(true);
    expect(forbiddenCall.content[0]?.text).toContain("FORBIDDEN");

    const repeatRes = await callMcp(
      "tools/call",
      {
        name: "resume_from_external",
        arguments: { workItemId: created.id, outcome: "cleared" },
      },
      { token: builder.token }
    );
    expect(repeatRes.status).toBe(200);
    const repeatCall = ToolCallResultSchema.parse(repeatRes.body.result);
    expect(repeatCall.isError).toBe(true);
    expect(repeatCall.content[0]?.text).toContain("INVALID_TRANSITION");

    const second = await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "chore",
        title: "Default resume outcome",
        specMarkdown: "Pause then resume with defaults",
        acceptanceCriteria: ["Uses resumed"],
        lane: "platform",
      },
      McpCreateWorkItemOutputSchema,
      builder.token
    );
    const secondClaim = await callMcpTool(
      "claim_task",
      { workItemId: second.id },
      McpClaimTaskOutputSchema,
      builder.token
    );
    await callMcpTool(
      "pause_for_external",
      {
        workItemId: second.id,
        fencingToken: secondClaim.fencingToken,
        externalRef: "run:456",
        checkCommand: "gh run view 456",
        remainingWork: "Wait for the second workflow",
      },
      McpPauseForExternalOutputSchema,
      builder.token
    );
    const defaultResume = await callMcpTool(
      "resume_from_external",
      { workItemId: second.id },
      McpResumeFromExternalOutputSchema,
      builder.token
    );
    expect(defaultResume).toEqual({ status: "ready" });

    const defaultEvents = await callMcpTool(
      "poll_lane_events",
      { projectId: project.id, roleId: "pm", lane: "platform", advanceCursor: false },
      McpPollLaneEventsOutputSchema,
      builder.token
    );
    const defaultLine = `worker:${second.itemKey} waiting-done run:456 resumed`;
    expect(defaultEvents.eventLines).toContain(defaultLine);
    expect(defaultLine.endsWith(" resumed")).toBe(true);
  });

  it("supports PM tools: create_work_item, update_work_item, search_work_items, lane filtering, and isBrief", async () => {
    const project = await seedProject({ key: "PM" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "pm-repo",
      installationId: 88,
    });
    const pm = await seedActor({
      id: "pm-agent",
      displayName: "PM",
      role: "triage_agent",
      scopes: ["tasks:read", "tasks:create", "tasks:write", "tasks:claim"],
    });

    const briefItem = await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "feature",
        title: "Frontend auth flow",
        specMarkdown: "Brief spec for OAuth login",
        acceptanceCriteria: ["Works"],
        lane: "frontend",
        isBrief: true,
        labels: ["auth", "ui"],
        targetRepoId: repo.id,
      },
      McpCreateWorkItemOutputSchema,
      pm.token
    );
    expect(briefItem.lane).toBe("frontend");
    expect(briefItem.isBrief).toBe(true);

    await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "chore",
        title: "Backend cleanup",
        specMarkdown: "Cleanup legacy SQL queries",
        acceptanceCriteria: ["Works"],
        lane: "backend",
        isBrief: false,
      },
      McpCreateWorkItemOutputSchema,
      pm.token
    );

    const updated = await callMcpTool(
      "update_work_item",
      {
        workItemId: briefItem.id,
        title: "Frontend OAuth login flow",
        isBrief: false,
        priority: 0,
        lane: "frontend",
      },
      McpUpdateWorkItemOutputSchema,
      pm.token
    );
    expect(updated.workItem.title).toBe("Frontend OAuth login flow");
    expect(updated.workItem.isBrief).toBe(false);
    expect(updated.workItem.priority).toBe(0);

    const readyFrontend = await callMcpTool(
      "list_ready_tasks",
      { projectId: project.id, lane: "frontend" },
      McpListReadyTasksOutputSchema,
      pm.token
    );
    expect(readyFrontend.items.map((i) => i.id)).toEqual([briefItem.id]);

    const searched = await callMcpTool(
      "search_work_items",
      {
        projectId: project.id,
        query: "OAuth",
        lane: "frontend",
        includePrs: true,
      },
      McpSearchWorkItemsOutputSchema,
      pm.token
    );
    expect(searched.items).toHaveLength(1);
    expect(searched.items[0]?.id).toBe(briefItem.id);
    expect(searched.items[0]?.pullRequests).toEqual([]);
  });

  it("escapes SQL LIKE wildcards in search_work_items", async () => {
    const project = await seedProject({ key: "SRCH" });
    const keyProject = await seedProject({ key: "OAUTH" });
    const pm = await seedActor({
      id: "like-pm",
      displayName: "PM",
      role: "triage_agent",
      scopes: ["tasks:read", "tasks:create", "tasks:write"],
    });

    async function create(
      projectId: string,
      input: { title: string; specMarkdown: string; labels?: string[] }
    ) {
      return callMcpTool(
        "create_work_item",
        {
          projectId,
          type: "bug",
          title: input.title,
          specMarkdown: input.specMarkdown,
          acceptanceCriteria: ["Covered"],
          ...(input.labels ? { labels: input.labels } : {}),
        },
        McpCreateWorkItemOutputSchema,
        pm.token
      );
    }

    await create(project.id, { title: "foo_bar", specMarkdown: "underscore title" });
    await create(project.id, { title: "fooxbar", specMarkdown: "single char decoy" });
    await create(project.id, { title: "100% done", specMarkdown: "percent complete" });
    await create(project.id, { title: "1000 done", specMarkdown: "no percent" });
    await create(project.id, { title: "path a\\b here", specMarkdown: "backslash path" });
    await create(project.id, { title: "path ab here", specMarkdown: "no backslash" });
    await create(project.id, {
      title: "prefix \\_literal suffix",
      specMarkdown: "backslash underscore",
    });
    await create(project.id, {
      title: "OAuth login screen",
      specMarkdown: "title channel only",
      labels: ["ui"],
    });
    await create(project.id, {
      title: "spec channel item",
      specMarkdown: "configure OAuth provider",
      labels: ["ui"],
    });
    await create(project.id, {
      title: "label channel item",
      specMarkdown: "no token here",
      labels: ["OAuth"],
    });
    const keyItem = await create(keyProject.id, {
      title: "key channel item",
      specMarkdown: "plain text",
      labels: ["ui"],
    });

    async function titles(projectId: string, query: string): Promise<string[]> {
      const searched = await callMcpTool(
        "search_work_items",
        { projectId, query },
        McpSearchWorkItemsOutputSchema,
        pm.token
      );
      return searched.items.map((item) => item.title).sort();
    }

    expect(await titles(project.id, "foo_bar")).toEqual(["foo_bar"]);
    expect(await titles(project.id, "  FOO_BAR  ")).toEqual(["foo_bar"]);
    expect(await titles(project.id, "%")).toEqual(["100% done"]);
    expect(await titles(project.id, "100%")).toEqual(["100% done"]);
    expect(await titles(project.id, "a\\b")).toEqual(["path a\\b here"]);
    expect(await titles(project.id, "\\_")).toEqual(["prefix \\_literal suffix"]);
    expect(await titles(project.id, "OAuth")).toEqual([
      "OAuth login screen",
      "label channel item",
      "spec channel item",
    ]);
    expect(keyItem.itemKey).toBe("OAUTH-1");
    expect(await titles(keyProject.id, "oauth")).toEqual(["key channel item"]);
  });

  it("guards specifying -> ready until spec and acceptance criteria are both present", async () => {
    const project = await seedProject({ key: "SPC" });
    const pm = await seedActor({
      id: "spec-pm",
      displayName: "PM",
      role: "triage_agent",
      scopes: ["tasks:read", "tasks:create", "tasks:write"],
    });

    const created = await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "feature",
        title: "Needs spec",
        specMarkdown: "Initial spec",
        status: "specifying",
      },
      McpCreateWorkItemOutputSchema,
      pm.token
    );
    expect(created.status).toBe("specifying");

    const createdReady = await callMcp(
      "tools/call",
      {
        name: "create_work_item",
        arguments: {
          projectId: project.id,
          type: "feature",
          title: "Ready without criteria",
          specMarkdown: "Has spec only",
          status: "ready",
        },
      },
      { token: pm.token }
    );
    expect(ToolCallResultSchema.parse(createdReady.body.result).isError).toBe(true);

    const rejected = await callMcp(
      "tools/call",
      { name: "update_work_item", arguments: { workItemId: created.id, status: "ready" } },
      { token: pm.token }
    );
    expect(ToolCallResultSchema.parse(rejected.body.result).isError).toBe(true);

    const stillRejected = await callMcp(
      "tools/call",
      {
        name: "update_work_item",
        arguments: {
          workItemId: created.id,
          acceptanceCriteria: ["It works"],
          status: "ready",
        },
      },
      { token: pm.token }
    );
    expect(ToolCallResultSchema.parse(stillRejected.body.result).isError).toBe(true);

    const submitted = await callMcpTool(
      "update_work_item",
      {
        workItemId: created.id,
        acceptanceCriteria: ["It works"],
        status: "awaiting_spec_approval",
      },
      McpUpdateWorkItemOutputSchema,
      pm.token
    );
    expect(submitted.workItem.status).toBe("awaiting_spec_approval");
  });

  it("uploads public visual media, rejects bad MIME and byte-identical pairs, and isolates /media/ from /api/v1/artifacts/", async () => {
    const project = await seedProject({ key: "MED" });
    const builder = await seedActor({
      id: "med-builder",
      displayName: "Media Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:create", "tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const workItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Visual QA task",
      specMarkdown: "Verify screenshot diff",
      acceptanceCriteria: ["Screenshots attached"],
      createdBy: builder.actor.id,
    });

    const badMimeRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${workItem.id}/media?label=bad`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${builder.token}`,
          "Content-Type": "text/plain",
        },
        body: "not an image",
      }
    );
    expect(badMimeRes.status).toBe(400);

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const form = new FormData();
    form.append("file", new File([pngBytes], "before.png", { type: "image/png" }));
    form.append("label", "Login before");
    form.append("pairGroup", "login-screen");
    form.append("pairRole", "before");

    const upload1Res = await SELF.fetch(
      `https://example.com/api/v1/work-items/${workItem.id}/media`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${builder.token}` },
        body: form,
      }
    );
    expect(upload1Res.status).toBe(201);
    const { media: uploaded1 } = await parseJsonResponse(
      upload1Res,
      z.object({ media: WorkItemMediaOutputSchema })
    );
    expect(uploaded1.r2Key.startsWith(`media/${workItem.id}/`)).toBe(true);
    expect(uploaded1.contentType).toBe("image/png");

    const dupUploadRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${workItem.id}/media?label=Login%20after&pairGroup=login-screen&pairRole=after`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${builder.token}`,
          "Content-Type": "image/png",
        },
        body: pngBytes,
      }
    );
    expect(dupUploadRes.status).toBe(409);

    const webpBytes = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4, 87, 69, 66, 80]);
    const upload2Res = await SELF.fetch(
      `https://example.com/api/v1/work-items/${workItem.id}/media?label=Login%20after&pairGroup=login-screen&pairRole=after`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${builder.token}`,
          "Content-Type": "image/webp",
        },
        body: webpBytes,
      }
    );
    expect(upload2Res.status).toBe(201);

    const publicMediaRes = await SELF.fetch(`https://example.com/${uploaded1.r2Key}`);
    expect(publicMediaRes.status).toBe(200);
    expect(publicMediaRes.headers.get("Content-Type")).toBe("image/png");
    expect(publicMediaRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const fetchedBytes = new Uint8Array(await publicMediaRes.arrayBuffer());
    expect(fetchedBytes).toEqual(pngBytes);

    const traversalRes = await SELF.fetch(
      "https://example.com/media/..%2Fartifacts%2Fsecret.json"
    );
    expect(traversalRes.status).toBe(400);

    const app = createApp();
    const ctx = createExecutionContext();
    const prodEnv: Env = { ...env, DEV_BYPASS_AUTH: "false" };

    const prodPublicMediaRes = await app.fetch(
      new Request(`https://example.com/${uploaded1.r2Key}`),
      prodEnv,
      ctx
    );
    expect(prodPublicMediaRes.status).toBe(200);

    const unauthArtifactRes = await app.fetch(
      new Request("https://example.com/api/v1/artifacts/some-item/secret.json"),
      prodEnv,
      ctx
    );
    expect(unauthArtifactRes.status).toBe(401);

    const badBearerArtifactRes = await SELF.fetch(
      "https://example.com/api/v1/artifacts/some-item/secret.json",
      { headers: { Authorization: "Bearer invalid-token" } }
    );
    expect(badBearerArtifactRes.status).toBe(401);
    await waitOnExecutionContext(ctx);
  });

  it("keeps get_task_context within 10k chars and preserves readable specMarkdown with 10 media entries", async () => {
    const project = await seedProject({ key: "M10" });
    const builder = await seedActor({
      id: "m10-builder",
      displayName: "Media 10 Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:create", "tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const specPrefix = "# Visual layout bug\n\nReproduce by opening the settings modal on narrow screens.";
    const longSpec = `${specPrefix}\n\n${"Details line for truncation verification.\n".repeat(300)}`;
    const workItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "bug",
      title: "Ten reference images task",
      specMarkdown: longSpec,
      acceptanceCriteria: ["All ten screenshots inspected"],
      createdBy: builder.actor.id,
    });

    for (let i = 0; i < 10; i += 1) {
      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, i, i + 1, i + 2, i + 3]);
      const form = new FormData();
      form.append("file", new File([pngBytes], `ref-${i + 1}.png`, { type: "image/png" }));
      form.append("label", `Reference screenshot ${i + 1}`);
      const res = await SELF.fetch(
        `https://example.com/api/v1/work-items/${workItem.id}/media`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${builder.token}` },
          body: form,
        }
      );
      expect(res.status).toBe(201);
    }

    const context = await callMcpTool(
      "get_task_context",
      { workItemId: workItem.id },
      McpTaskContextOutputSchema,
      builder.token
    );
    expect(context.media).toHaveLength(10);
    expect(JSON.stringify(context).length).toBeLessThanOrEqual(10_000);
    expect(context.specMarkdown.startsWith(specPrefix)).toBe(true);
  });

  it("supports Layer 2 boot report, role bus deduplication, lane cursor polling, and WebSocket afterSeq replay", async () => {
    const project = await seedProject({ key: "L2" });
    const pm = await seedActor({
      id: "l2-pm",
      displayName: "L2 PM",
      role: "triage_agent",
      scopes: ["tasks:read", "tasks:create", "tasks:write"],
    });

    const frontItem = await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "feature",
        title: "Frontend widget",
        specMarkdown: "Build widget",
        acceptanceCriteria: ["Works"],
        lane: "frontend",
      },
      McpCreateWorkItemOutputSchema,
      pm.token
    );
    await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "feature",
        title: "Backend endpoint",
        specMarkdown: "Build endpoint",
        acceptanceCriteria: ["Works"],
        lane: "backend",
      },
      McpCreateWorkItemOutputSchema,
      pm.token
    );

    const sentMsg1 = await callMcpTool(
      "send_role_message",
      {
        projectId: project.id,
        toRole: "frontend-lead",
        lane: "frontend",
        workItemId: frontItem.id,
        subject: "Spec ready",
        body: "Please pick up the frontend widget",
      },
      McpSendRoleMessageOutputSchema,
      pm.token
    );
    expect(sentMsg1.message.status).toBe("unread");

    const boot = await callMcpTool(
      "get_boot_report",
      { projectId: project.id, roleId: "frontend-lead", lane: "frontend" },
      McpGetBootReportOutputSchema,
      pm.token
    );
    expect(boot.readyItems[0]?.id).toBe(frontItem.id);
    expect(boot.unreadMessages.map((m) => m.id)).toEqual([sentMsg1.message.id]);
    expect(boot.latestEventSeq).toBeGreaterThanOrEqual(3);

    const poll1 = await callMcpTool(
      "poll_lane_events",
      { projectId: project.id, roleId: "frontend-lead", lane: "frontend" },
      McpPollLaneEventsOutputSchema,
      pm.token
    );
    expect(poll1.eventLines).toContain(`worker:${frontItem.itemKey} created ready`);
    expect(poll1.eventLines.some((l) => l.includes("Backend endpoint"))).toBe(false);
    expect(poll1.eventLines.some((l) => l.startsWith(`bus:frontend-lead ${sentMsg1.message.id}`))).toBe(false);
    expect(poll1.cursor).toBe(1);
    expect(poll1.cursor).toBeLessThan(boot.latestEventSeq);

    const sentMsg2 = await callMcpTool(
      "send_role_message",
      {
        projectId: project.id,
        toRole: "frontend-lead",
        lane: "frontend",
        subject: "Follow up",
        body: "Second message",
      },
      McpSendRoleMessageOutputSchema,
      pm.token
    );

    const poll2 = await callMcpTool(
      "poll_lane_events",
      { projectId: project.id, roleId: "frontend-lead", lane: "frontend" },
      McpPollLaneEventsOutputSchema,
      pm.token
    );
    expect(poll2.eventLines).toEqual([
      `bus:frontend-lead ${sentMsg2.message.id} "Follow up"`,
    ]);
    expect(poll2.cursor).toBe(1);

    const pollBackend = await callMcpTool(
      "poll_lane_events",
      { projectId: project.id, roleId: "frontend-lead", lane: "backend" },
      McpPollLaneEventsOutputSchema,
      pm.token
    );
    expect(pollBackend.eventLines.some((l) => l.includes("created ready"))).toBe(true);
    expect(pollBackend.cursor).toBe(2);

    const acked = await callMcpTool(
      "ack_role_message",
      { messageId: sentMsg2.message.id, status: "archived" },
      McpAckRoleMessageOutputSchema,
      pm.token
    );
    expect(acked.message.status).toBe("archived");

    const wsRes = await SELF.fetch(
      `https://example.com/ws/projects/${project.id}?afterSeq=0`,
      {
        headers: {
          Authorization: `Bearer ${pm.token}`,
          Upgrade: "websocket",
          Connection: "Upgrade",
        },
      }
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket;
    expect(ws).toBeDefined();
    if (!ws) {
      throw new Error("Expected WebSocket");
    }
    const replayed: Array<{ seq: number; eventLine: string }> = [];
    ws.accept();
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        const parsed = JSON.parse(event.data) as { seq: number; eventLine: string };
        replayed.push(parsed);
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(replayed.length).toBeGreaterThanOrEqual(4);
    expect(replayed[0]?.seq).toBe(1);
    expect(replayed.some((e) => e.eventLine === `worker:${frontItem.itemKey} created ready`)).toBe(true);
    ws.close();
  });
});
