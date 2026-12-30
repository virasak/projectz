import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/api/routes";
import {
  McpClaimTaskOutputSchema,
  McpCreateSubtaskOutputSchema,
  McpCreateWorkItemOutputSchema,
  McpDeclareBlockerOutputSchema,
  McpGetBootReportOutputSchema,
  McpListReadyTasksOutputSchema,
  McpRequestHumanApprovalOutputSchema,
  McpSearchWorkItemsOutputSchema,
  McpSendRoleMessageOutputSchema,
  McpTaskContextOutputSchema,
  McpUpdateWorkItemOutputSchema,
} from "../src/domain/schemas";
import {
  ClaimReviewResponseSchema,
  ReleaseReviewResponseSchema,
  RenewReviewResponseSchema,
  ReviewTasksResponseSchema,
  WorkerLogsResponseSchema,
} from "../src/domain/worker-protocol";
import { buildWorkItemPermalink } from "../src/lib/urls";
import { addProjectRepository } from "../src/services/work-items";
import { applyTestMigrations, callMcp, seedActor, seedProject } from "./helpers";

const ToolsListResultSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
    })
  ),
});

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
  token: string,
  id?: number
): Promise<T> {
  const res = await callMcp("tools/call", { name, arguments: args }, { token, id });
  expect(res.status).toBe(200);
  expect(res.body.error).toBeUndefined();
  const parsed = ToolCallResultSchema.parse(res.body.result);
  expect(parsed.isError).not.toBe(true);
  return outputSchema.parse(parsed.structuredContent);
}

describe("Remote MCP server (/mcp)", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("initializes, lists all 26 tools, enforces Bearer auth scopes, and executes core tools", async () => {
    const project = await seedProject({
      key: "MCP",
      trustBoundaryGlobs: ["src/auth/**"],
    });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "mcp-repo",
      installationId: 99,
    });

    const builder = await seedActor({
      id: "mcp-builder",
      displayName: "MCP Builder",
      role: "builder_agent",
      scopes: [
        "tasks:read",
        "tasks:claim",
        "tasks:write",
        "tasks:create",
        "approvals:request",
      ],
    });
    const reviewer = await seedActor({
      id: "mcp-reviewer",
      displayName: "MCP Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const human = await seedActor({
      id: "mcp-human",
      displayName: "MCP Human",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const parentTask = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Implement MCP telemetry",
      specMarkdown: "Expose telemetry tool details",
      acceptanceCriteria: ["Handles all cases"],
      targetRepoId: repo.id,
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: "dev-human",
    });

    const badAuthRes = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer invalid-token-123",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "tools/list",
        params: {},
      }),
    });
    expect(badAuthRes.status).toBe(401);

    const initRes = await callMcp(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "vitest-mcp-client", version: "1.0.0" },
      },
      { token: builder.token, id: 1 }
    );
    expect(initRes.status).toBe(200);
    expect(initRes.body.error).toBeUndefined();

    const listToolsRes = await callMcp("tools/list", {}, { token: builder.token, id: 2 });
    expect(listToolsRes.status).toBe(200);
    const toolsParsed = ToolsListResultSchema.parse(listToolsRes.body.result);
    const toolNames = toolsParsed.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      "ack_role_message",
      "claim_review",
      "claim_task",
      "create_subtask",
      "create_work_item",
      "declare_blocker",
      "get_boot_report",
      "get_task_context",
      "list_connected_workers",
      "list_ready_tasks",
      "list_review_tasks",
      "list_worker_logs",
      "pause_for_external",
      "poll_lane_events",
      "record_review_finding",
      "release_review",
      "renew_lease",
      "renew_review",
      "request_human_approval",
      "resume_from_external",
      "save_checkpoint",
      "search_work_items",
      "send_role_message",
      "submit_for_review",
      "submit_review_verdict",
      "update_work_item",
    ]);

    const readyRes = await callMcp(
      "tools/call",
      { name: "list_ready_tasks", arguments: { projectId: project.id } },
      { token: builder.token, id: 3 }
    );
    const readyCall = ToolCallResultSchema.parse(readyRes.body.result);
    expect(readyCall.isError).not.toBe(true);
    const readyItems = z
      .object({ items: z.array(z.object({ id: z.string(), itemKey: z.string() })) })
      .parse(readyCall.structuredContent);
    expect(readyItems.items).toHaveLength(1);
    expect(readyItems.items[0]?.id).toBe(parentTask.id);

    const forbiddenClaim = await callMcp(
      "tools/call",
      { name: "claim_task", arguments: { workItemId: parentTask.id } },
      { token: reviewer.token, id: 4 }
    );
    const forbiddenClaimCall = ToolCallResultSchema.parse(forbiddenClaim.body.result);
    expect(forbiddenClaimCall.isError).toBe(true);
    expect(forbiddenClaimCall.content[0]?.text).toContain("FORBIDDEN");

    const claimRes = await callMcp(
      "tools/call",
      { name: "claim_task", arguments: { workItemId: parentTask.id, ttlSeconds: 300 } },
      { token: builder.token, id: 5 }
    );
    const claimCall = ToolCallResultSchema.parse(claimRes.body.result);
    expect(claimCall.isError).not.toBe(true);
    const claimData = z
      .object({
        leaseId: z.string(),
        fencingToken: z.number(),
        expiresAt: z.string(),
        recommendedBranch: z.string(),
      })
      .parse(claimCall.structuredContent);
    expect(claimData.fencingToken).toBe(1);

    const renewRes = await callMcp(
      "tools/call",
      {
        name: "renew_lease",
        arguments: {
          workItemId: parentTask.id,
          fencingToken: claimData.fencingToken,
          ttlSeconds: 600,
        },
      },
      { token: builder.token, id: 6 }
    );
    expect(ToolCallResultSchema.parse(renewRes.body.result).isError).not.toBe(true);

    const checkpointRes = await callMcp(
      "tools/call",
      {
        name: "save_checkpoint",
        arguments: {
          workItemId: parentTask.id,
          fencingToken: claimData.fencingToken,
          summary: "Implemented telemetry query",
          decisions: ["Aggregate in SQL"],
          filesTouched: ["src/services/work-items.ts"],
          nextStep: "Run integration suite",
          turnsUsedDelta: 2,
          costUsdDelta: 0.25,
          artifactPayload: { trace: "ok" },
        },
      },
      { token: builder.token, id: 7 }
    );
    const cpData = z
      .object({
        checkpointId: z.string(),
        status: z.string(),
        budgetExceeded: z.boolean(),
        artifactR2Key: z.string().nullable(),
      })
      .parse(ToolCallResultSchema.parse(checkpointRes.body.result).structuredContent);
    expect(cpData.status).toBe("in_progress");
    expect(cpData.artifactR2Key).toContain(`artifacts/${parentTask.id}/checkpoint-`);

    const subtaskRes = await callMcp(
      "tools/call",
      {
        name: "create_subtask",
        arguments: {
          projectId: project.id,
          parentId: parentTask.id,
          type: "chore",
          title: "Follow-up cleanup",
          specMarkdown: "Remove dead helper",
          acceptanceCriteria: ["Clean build"],
        },
      },
      { token: builder.token, id: 8 }
    );
    const subtaskData = z
      .object({ id: z.string(), itemKey: z.string(), status: z.string() })
      .parse(ToolCallResultSchema.parse(subtaskRes.body.result).structuredContent);
    expect(subtaskData.itemKey).toBe("MCP-2");

    const ctxRes = await callMcp(
      "tools/call",
      { name: "get_task_context", arguments: { workItemId: parentTask.id } },
      { token: builder.token, id: 9 }
    );
    const ctxData = z
      .object({
        recentCheckpoints: z.array(z.unknown()),
        artifactUris: z.array(z.object({ r2Key: z.string(), uri: z.string() })),
      })
      .parse(ToolCallResultSchema.parse(ctxRes.body.result).structuredContent);
    expect(ctxData.recentCheckpoints).toHaveLength(1);
    expect(ctxData.artifactUris).toHaveLength(1);

    const submitRes = await callMcp(
      "tools/call",
      {
        name: "submit_for_review",
        arguments: {
          workItemId: parentTask.id,
          fencingToken: claimData.fencingToken,
          summary: "All tests pass",
          filesChanged: ["src/services/work-items.ts"],
          verificationPacket: {
            summary: "Vitest green",
            testsRun: [{ command: "vitest run", passed: true }],
            filesChanged: ["src/services/work-items.ts"],
          },
          pullRequest: {
            repoId: repo.id,
            prNumber: 12,
            prUrl: "https://github.com/acme/mcp-repo/pull/12",
            branchName: claimData.recommendedBranch,
            headSha: "1234567",
            ciStatus: "success",
          },
        },
      },
      { token: builder.token, id: 10 }
    );
    const submitData = z
      .object({
        status: z.string(),
        verificationR2Key: z.string().nullable(),
      })
      .parse(ToolCallResultSchema.parse(submitRes.body.result).structuredContent);
    expect(submitData.status).toBe("in_review");
    expect(submitData.verificationR2Key).toContain(`artifacts/${parentTask.id}/verification-`);

    const reviewTasks = await callMcpTool(
      "list_review_tasks",
      { projectId: project.id, focus: "security" },
      ReviewTasksResponseSchema,
      reviewer.token,
      11
    );
    expect(reviewTasks.projectId).toBe(project.id);
    expect(reviewTasks.focus).toBe("security");
    expect(reviewTasks.items).toHaveLength(1);
    expect(reviewTasks.items[0]).toMatchObject({
      workItemId: parentTask.id,
      itemKey: parentTask.itemKey,
      status: "in_review",
      focus: "security",
      headSha: "1234567",
      prNumber: 12,
    });

    const forbiddenReview = await callMcp(
      "tools/call",
      {
        name: "record_review_finding",
        arguments: {
          workItemId: parentTask.id,
          verdict: "approved",
          severity: "info",
          body: "Should fail scope check",
        },
      },
      { token: builder.token, id: 12 }
    );
    expect(ToolCallResultSchema.parse(forbiddenReview.body.result).isError).toBe(true);
    expect(ToolCallResultSchema.parse(forbiddenReview.body.result).content[0]?.text).toContain(
      "FORBIDDEN"
    );

    const claimReview = await callMcpTool(
      "claim_review",
      {
        workItemId: parentTask.id,
        focus: "code",
        reviewedSha: "1234567",
        ttlSeconds: 300,
      },
      ClaimReviewResponseSchema,
      reviewer.token,
      13
    );
    expect(claimReview.workItemId).toBe(parentTask.id);
    expect(claimReview.focus).toBe("code");
    expect(claimReview.reviewedSha).toBe("1234567");

    const renewReview = await callMcpTool(
      "renew_review",
      {
        workItemId: parentTask.id,
        leaseId: claimReview.leaseId,
        ttlSeconds: 600,
      },
      RenewReviewResponseSchema,
      reviewer.token,
      14
    );
    expect(renewReview.leaseId).toBe(claimReview.leaseId);

    const reviewRes = await callMcp(
      "tools/call",
      {
        name: "record_review_finding",
        arguments: {
          workItemId: parentTask.id,
          verdict: "approved",
          severity: "info",
          body: "Looks clean and well tested",
          reviewLeaseId: claimReview.leaseId,
        },
      },
      { token: reviewer.token, id: 15 }
    );
    const reviewData = z
      .object({ findingId: z.string(), status: z.string(), fixRoundsUsed: z.number() })
      .parse(ToolCallResultSchema.parse(reviewRes.body.result).structuredContent);
    expect(reviewData.status).toBe("in_review");
    expect(reviewData.fixRoundsUsed).toBe(0);

    const releaseReview = await callMcpTool(
      "release_review",
      {
        workItemId: parentTask.id,
        leaseId: claimReview.leaseId,
        reason: "done_with_findings",
      },
      ReleaseReviewResponseSchema,
      reviewer.token,
      16
    );
    expect(releaseReview.released).toBe(true);

    const unleasedApprovalRes = await callMcp(
      "tools/call",
      {
        name: "request_human_approval",
        arguments: {
          workItemId: parentTask.id,
          gateType: "pr_merge",
          reason: "Unleased non-human should fail",
        },
      },
      { token: builder.token, id: 17 }
    );
    const unleasedApprovalCall = ToolCallResultSchema.parse(unleasedApprovalRes.body.result);
    expect(unleasedApprovalCall.isError).toBe(true);
    expect(unleasedApprovalCall.content[0]?.text).toContain("CONFLICT");

    const approvalRes = await callMcp(
      "tools/call",
      {
        name: "request_human_approval",
        arguments: {
          workItemId: parentTask.id,
          gateType: "pr_merge",
          reason: "Ready for merge sign-off",
        },
      },
      { token: human.token, id: 18 }
    );
    const approvalData = z
      .object({ gateId: z.string(), status: z.string() })
      .parse(ToolCallResultSchema.parse(approvalRes.body.result).structuredContent);
    expect(approvalData.status).toBe("awaiting_human_approval");

    const workerLogs = await callMcpTool(
      "list_worker_logs",
      { projectId: project.id, limit: 10 },
      WorkerLogsResponseSchema,
      builder.token,
      19
    );
    expect(workerLogs).toEqual({
      projectId: project.id,
      entries: [],
      latestId: 0,
      hasMore: false,
    });
  });

  it("exposes permalinks across MCP tools and resolves update_work_item and get_task_context by itemKey and ULID", async () => {
    const project = await seedProject({ key: "CORE" });
    const actor = await seedActor({
      id: "mcp-core-pm",
      displayName: "MCP Core PM",
      role: "triage_agent",
      scopes: [
        "tasks:read",
        "tasks:create",
        "tasks:write",
        "tasks:claim",
        "approvals:request",
      ],
    });

    const created = await callMcpTool(
      "create_work_item",
      {
        projectId: project.id,
        type: "feature",
        title: "Build ticket detail page",
        specMarkdown: "Add permalink and itemKey lookup support",
        acceptanceCriteria: ["Permalink returned"],
        lane: "frontend",
      },
      McpCreateWorkItemOutputSchema,
      actor.token,
      101
    );
    expect(created.itemKey).toBe("CORE-1");
    expect(created.permalink).toBe(buildWorkItemPermalink(env, "CORE-1"));
    expect(created.permalink.endsWith("/tickets/CORE-1")).toBe(true);

    const subtask = await callMcpTool(
      "create_subtask",
      {
        projectId: project.id,
        parentId: created.id,
        type: "chore",
        title: "Add unit tests for permalinks",
        specMarkdown: "Verify MCP tool outputs include permalink",
        acceptanceCriteria: ["Tests pass"],
      },
      McpCreateSubtaskOutputSchema,
      actor.token,
      102
    );
    expect(subtask.itemKey).toBe("CORE-2");
    expect(subtask.permalink).toBe(buildWorkItemPermalink(env, "CORE-2"));
    expect(subtask.permalink.endsWith("/tickets/CORE-2")).toBe(true);

    const ready = await callMcpTool(
      "list_ready_tasks",
      { projectId: project.id },
      McpListReadyTasksOutputSchema,
      actor.token,
      103
    );
    expect(ready.items.map((item) => [item.itemKey, item.permalink])).toEqual([
      ["CORE-1", buildWorkItemPermalink(env, "CORE-1")],
      ["CORE-2", buildWorkItemPermalink(env, "CORE-2")],
    ]);

    const searched = await callMcpTool(
      "search_work_items",
      { projectId: project.id, query: "permalink" },
      McpSearchWorkItemsOutputSchema,
      actor.token,
      104
    );
    expect(searched.items).toHaveLength(2);
    for (const item of searched.items) {
      expect(item.permalink).toBe(buildWorkItemPermalink(env, item.itemKey));
    }

    const updatedByUlid = await callMcpTool(
      "update_work_item",
      {
        workItemId: created.id,
        title: "Build ticket detail page (ULID update)",
        priority: 1,
      },
      McpUpdateWorkItemOutputSchema,
      actor.token,
      105
    );
    expect(updatedByUlid.workItem.id).toBe(created.id);
    expect(updatedByUlid.workItem.itemKey).toBe("CORE-1");
    expect(updatedByUlid.workItem.title).toBe("Build ticket detail page (ULID update)");
    expect(updatedByUlid.workItem.priority).toBe(1);
    expect(updatedByUlid.workItem.permalink).toBe(buildWorkItemPermalink(env, "CORE-1"));

    const updatedByKey = await callMcpTool(
      "update_work_item",
      {
        workItemId: "CORE-1",
        title: "Build ticket detail page (key update)",
        priority: 0,
      },
      McpUpdateWorkItemOutputSchema,
      actor.token,
      106
    );
    expect(updatedByKey.workItem.id).toBe(created.id);
    expect(updatedByKey.workItem.itemKey).toBe("CORE-1");
    expect(updatedByKey.workItem.title).toBe("Build ticket detail page (key update)");
    expect(updatedByKey.workItem.priority).toBe(0);
    expect(updatedByKey.workItem.permalink).toBe(buildWorkItemPermalink(env, "CORE-1"));

    const updatedByLowerKey = await callMcpTool(
      "update_work_item",
      {
        workItemId: "core-1",
        isBrief: false,
      },
      McpUpdateWorkItemOutputSchema,
      actor.token,
      107
    );
    expect(updatedByLowerKey.workItem.id).toBe(created.id);
    expect(updatedByLowerKey.workItem.permalink).toBe(buildWorkItemPermalink(env, "CORE-1"));

    const [ctxByUlid, ctxByUpperKey, ctxByLowerKey] = await Promise.all([
      callMcpTool(
        "get_task_context",
        { workItemId: created.id },
        McpTaskContextOutputSchema,
        actor.token,
        108
      ),
      callMcpTool(
        "get_task_context",
        { workItemId: "CORE-1" },
        McpTaskContextOutputSchema,
        actor.token,
        109
      ),
      callMcpTool(
        "get_task_context",
        { workItemId: "core-1" },
        McpTaskContextOutputSchema,
        actor.token,
        110
      ),
    ]);
    expect(ctxByUpperKey.workItem).toEqual(ctxByUlid.workItem);
    expect(ctxByLowerKey.workItem).toEqual(ctxByUlid.workItem);
    expect(ctxByUlid.workItem.id).toBe(created.id);
    expect(ctxByUlid.workItem.itemKey).toBe("CORE-1");
    expect(ctxByUlid.workItem.title).toBe("Build ticket detail page (key update)");
    expect(ctxByUlid.workItem.permalink).toBe(buildWorkItemPermalink(env, "CORE-1"));

    const claim = await callMcpTool(
      "claim_task",
      { workItemId: created.id, ttlSeconds: 300 },
      McpClaimTaskOutputSchema,
      actor.token,
      111
    );
    const gate = await callMcpTool(
      "request_human_approval",
      {
        workItemId: created.id,
        fencingToken: claim.fencingToken,
        gateType: "production_action",
        reason: "Confirm deployment readiness",
      },
      McpRequestHumanApprovalOutputSchema,
      actor.token,
      112
    );
    expect(gate.status).toBe("awaiting_human_approval");

    const boot = await callMcpTool(
      "get_boot_report",
      { projectId: project.id, roleId: "human-reviewer", lane: "frontend" },
      McpGetBootReportOutputSchema,
      actor.token,
      113
    );
    expect(boot.readyItems.map((item) => [item.itemKey, item.permalink])).toEqual([
      ["CORE-2", buildWorkItemPermalink(env, "CORE-2")],
    ]);
    expect(boot.activeItems.map((item) => [item.itemKey, item.permalink])).toEqual([
      ["CORE-1", buildWorkItemPermalink(env, "CORE-1")],
    ]);
    expect(boot.pendingGates).toHaveLength(1);
    expect(boot.pendingGates[0]?.itemKey).toBe("CORE-1");
    expect(boot.pendingGates[0]?.permalink).toBe(buildWorkItemPermalink(env, "CORE-1"));

    const app = createApp();
    const execCtx = createExecutionContext();
    const relRes = await app.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${actor.token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 114,
          method: "tools/call",
          params: { name: "get_task_context", arguments: { workItemId: "CORE-1" } },
        }),
      }),
      { ...env, APP_BASE_URL: "" },
      execCtx
    );
    expect(relRes.status).toBe(200);
    const relContentType = relRes.headers.get("Content-Type") ?? "";
    const relRawText = await relRes.text();
    let relJsonPayload: unknown;
    if (relContentType.includes("text/event-stream")) {
      const dataLines: string[] = [];
      for (const line of relRawText.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        } else if (line.trim() === "" && dataLines.length > 0) {
          break;
        }
      }
      relJsonPayload = JSON.parse(dataLines.join("\n"));
    } else {
      relJsonPayload = JSON.parse(relRawText);
    }
    const relParsed = z
      .object({
        result: ToolCallResultSchema,
      })
      .parse(relJsonPayload);
    const relTaskCtx = McpTaskContextOutputSchema.parse(relParsed.result.structuredContent);
    expect(relTaskCtx.workItem.permalink).toBe("/tickets/CORE-1");
    await waitOnExecutionContext(execCtx);
  });

  it("redacts unexpected internal errors returned by MCP tools", async () => {
    const project = await seedProject({ key: "REDACT", name: "MCP Redaction Test" });
    vi.spyOn(env.DB, "prepare").mockImplementationOnce(() => {
      throw new Error("secret database connection string leaked");
    });

    const app = createApp();
    const execCtx = createExecutionContext();
    const res = await app.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 901,
          method: "tools/call",
          params: {
            name: "list_ready_tasks",
            arguments: { projectId: project.id },
          },
        }),
      }),
      env,
      execCtx
    );
    expect(res.status).toBe(200);
    const contentType = res.headers.get("Content-Type") ?? "";
    const rawText = await res.text();
    let jsonPayload: unknown;
    if (contentType.includes("text/event-stream")) {
      const dataLines: string[] = [];
      for (const line of rawText.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        } else if (line.trim() === "" && dataLines.length > 0) {
          break;
        }
      }
      jsonPayload = JSON.parse(dataLines.join("\n"));
    } else {
      jsonPayload = JSON.parse(rawText);
    }

    const parsed = z.object({ result: ToolCallResultSchema }).parse(jsonPayload);
    expect(parsed.result.isError).toBe(true);
    const errorText = parsed.result.content[0]?.text ?? "";
    expect(errorText).toContain("INTERNAL_ERROR");
    expect(errorText).toContain("Internal server error");
    expect(errorText).not.toContain("secret database connection string leaked");
    await waitOnExecutionContext(execCtx);
  });

  it("rejects privileged update_work_item status transitions for non-human MCP actors with FORBIDDEN", async () => {
    const project = await seedProject({ key: "MCPGOV", name: "MCP Governance Test" });
    const builder = await seedActor({
      id: "mcp-gov-builder",
      displayName: "MCP Governance Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "approvals:request"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Review-protected item",
      specMarkdown: "Cannot self-complete via update_work_item",
      acceptanceCriteria: ["Reviewed"],
      createdBy: builder.actor.id,
    });
    const lease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });
    await stub.submitForReview({
      workItemId: item.id,
      actorId: builder.actor.id,
      fencingToken: lease.fencingToken,
      summary: "Submitted",
      filesChanged: ["src/index.ts"],
    });

    const callRes = await callMcp(
      "tools/call",
      {
        name: "update_work_item",
        arguments: { workItemId: item.id, status: "done" },
      },
      { token: builder.token }
    );
    const toolResult = ToolCallResultSchema.parse(callRes.body.result);
    expect(toolResult.isError).toBe(true);
    const payload = JSON.parse(toolResult.content[0]?.text ?? "{}") as {
      error?: { code?: string };
    };
    expect(payload.error?.code).toBe("FORBIDDEN");
    expect((await stub.getLeaseSnapshot(item.id))?.status).toBe("in_review");

    const bypassApprovalRes = await callMcp(
      "tools/call",
      {
        name: "update_work_item",
        arguments: { workItemId: item.id, status: "awaiting_human_approval" },
      },
      { token: builder.token }
    );
    const bypassApprovalResult = ToolCallResultSchema.parse(bypassApprovalRes.body.result);
    expect(bypassApprovalResult.isError).toBe(true);
    const bypassPayload = JSON.parse(bypassApprovalResult.content[0]?.text ?? "{}") as {
      error?: { code?: string };
    };
    expect(bypassPayload.error?.code).toBe("FORBIDDEN");
    expect((await stub.getLeaseSnapshot(item.id))?.status).toBe("in_review");

    // Same non-human actor can still update metadata on the item
    const metadataUpdate = await callMcpTool(
      "update_work_item",
      { workItemId: item.id, priority: 1 },
      McpUpdateWorkItemOutputSchema,
      builder.token
    );
    expect(metadataUpdate.workItem.priority).toBe(1);
    expect(metadataUpdate.workItem.status).toBe("in_review");

    // Forwarding expectedStatus rejects mismatched status with CONFLICT
    const conflictRes = await callMcp(
      "tools/call",
      {
        name: "update_work_item",
        arguments: { workItemId: item.id, priority: 0, expectedStatus: "ready" },
      },
      { token: builder.token }
    );
    const conflictResult = ToolCallResultSchema.parse(conflictRes.body.result);
    expect(conflictResult.isError).toBe(true);
    const conflictPayload = JSON.parse(conflictResult.content[0]?.text ?? "{}") as {
      error?: { code?: string };
    };
    expect(conflictPayload.error?.code).toBe("CONFLICT");
    expect((await stub.getLeaseSnapshot(item.id))?.status).toBe("in_review");
  });

  it("prevents non-human MCP actors from spoofing send_role_message fromRole while preserving human overrides", async () => {
    const project = await seedProject({ key: "MCPBUS", name: "MCP Role Bus Auth Test" });
    const builder = await seedActor({
      id: "mcp-bus-builder",
      displayName: "MCP Bus Builder",
      role: "builder_agent",
      scopes: ["tasks:write"],
    });
    const human = await seedActor({
      id: "mcp-bus-human",
      displayName: "MCP Bus Human",
      role: "human",
      scopes: ["tasks:write"],
    });

    for (const spoofed of ["human", "pm", "reviewer_agent"]) {
      const spoofRes = await callMcp(
        "tools/call",
        {
          name: "send_role_message",
          arguments: {
            projectId: project.id,
            fromRole: spoofed,
            toRole: "tl-backend",
            subject: "MCP spoof attempt",
            body: "Trying to impersonate another role",
          },
        },
        { token: builder.token }
      );
      const toolResult = ToolCallResultSchema.parse(spoofRes.body.result);
      expect(toolResult.isError).toBe(true);
      const payload = JSON.parse(toolResult.content[0]?.text ?? "{}") as {
        error?: { code?: string };
      };
      expect(payload.error?.code).toBe("FORBIDDEN");
    }

    const builderOmitted = await callMcpTool(
      "send_role_message",
      {
        projectId: project.id,
        toRole: "tl-backend",
        subject: "Builder default",
        body: "Omitted fromRole",
      },
      McpSendRoleMessageOutputSchema,
      builder.token
    );
    expect(builderOmitted.message.fromRole).toBe("builder_agent");

    const builderSelf = await callMcpTool(
      "send_role_message",
      {
        projectId: project.id,
        fromRole: "builder_agent",
        toRole: "tl-backend",
        subject: "Builder self",
        body: "Matching fromRole",
      },
      McpSendRoleMessageOutputSchema,
      builder.token
    );
    expect(builderSelf.message.fromRole).toBe("builder_agent");

    const humanOmitted = await callMcpTool(
      "send_role_message",
      {
        projectId: project.id,
        toRole: "tl-backend",
        subject: "Human default",
        body: "Omitted fromRole",
      },
      McpSendRoleMessageOutputSchema,
      human.token
    );
    expect(humanOmitted.message.fromRole).toBe("human");

    const humanOverride = await callMcpTool(
      "send_role_message",
      {
        projectId: project.id,
        fromRole: "pm",
        toRole: "tl-backend",
        subject: "Human override",
        body: "Explicit pm override",
      },
      McpSendRoleMessageOutputSchema,
      human.token
    );
    expect(humanOverride.message.fromRole).toBe("pm");

    const rows = await env.DB.prepare(
      "SELECT from_role, subject FROM role_messages WHERE project_id = ?"
    )
      .bind(project.id)
      .all<{ from_role: string; subject: string }>();
    expect(rows.results).toHaveLength(4);
    expect(rows.results.some((r) => r.subject === "MCP spoof attempt")).toBe(false);
  });

  it("enforces Origin allowlist on /mcp using request hostname and valid APP_BASE_URL", async () => {
    const actor = await seedActor({
      id: "mcp-origin-actor",
      displayName: "Origin Actor",
      role: "builder_agent",
      scopes: ["tasks:read"],
    });
    const app = createApp();
    const mcpBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });

    const postMcp = async (
      url: string,
      origin: string | undefined,
      appBaseUrl: string | undefined
    ): Promise<Response> => {
      const headers = new Headers({
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${actor.token}`,
      });
      if (origin !== undefined) {
        headers.set("Origin", origin);
      }
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request(url, { method: "POST", headers, body: mcpBody }),
        { ...env, APP_BASE_URL: appBaseUrl },
        ctx
      );
      await waitOnExecutionContext(ctx);
      return res;
    };

    expect((await postMcp("https://example.com/mcp", undefined, undefined)).status).toBe(200);
    expect(
      (await postMcp("https://example.com/mcp", "https://example.com", undefined)).status
    ).toBe(200);
    expect(
      (
        await postMcp(
          "https://api.internal.example/mcp",
          "https://app.projectz.test",
          "https://app.projectz.test"
        )
      ).status
    ).toBe(200);
    expect(
      (
        await postMcp(
          "https://example.com/mcp",
          "https://evil.example.com",
          "https://app.projectz.test"
        )
      ).status
    ).toBe(403);
    expect(
      (await postMcp("https://example.com/mcp", "null", "https://app.projectz.test")).status
    ).toBe(403);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const badBaseUrl of ["not-a-url", "javascript://evil.example.com", "ftp://files.example.com"]) {
      warnSpy.mockClear();
      expect(
        (await postMcp("https://example.com/mcp", "https://example.com", badBaseUrl)).status
      ).toBe(200);
      if (badBaseUrl === "not-a-url") {
        expect(warnSpy).toHaveBeenCalledTimes(1);
        const loggedRaw = String(warnSpy.mock.calls[0]?.[0]);
        expect(loggedRaw).not.toContain(badBaseUrl);
        const logged = z
          .object({
            level: z.literal("warn"),
            event: z.literal("mcp_invalid_app_base_url"),
            error: z.object({ name: z.string(), message: z.string() }),
          })
          .parse(JSON.parse(loggedRaw));
        expect(logged.event).toBe("mcp_invalid_app_base_url");
      } else {
        expect(warnSpy).not.toHaveBeenCalled();
      }
      expect(
        (await postMcp("https://example.com/mcp", "https://evil.example.com", badBaseUrl)).status
      ).toBe(403);
      expect(
        (await postMcp("https://example.com/mcp", "https://files.example.com", badBaseUrl)).status
      ).toBe(403);
    }
  });

  it("declares a runtime blocker for the lease holder and rejects reason, token, actor, scope, and status failures", async () => {
    const project = await seedProject({ key: "MCPBLK", name: "MCP Blocker" });
    const holder = await seedActor({
      id: "mcp-block-holder",
      displayName: "MCP Block Holder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const otherWriter = await seedActor({
      id: "mcp-block-other",
      displayName: "MCP Block Other",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const reader = await seedActor({
      id: "mcp-block-reader",
      displayName: "MCP Block Reader",
      role: "builder_agent",
      scopes: ["tasks:read"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Needs a credential",
      specMarkdown: "Stop when the credential is missing",
      acceptanceCriteria: ["Blocker is declared by the lease holder"],
      createdBy: holder.actor.id,
    });

    async function callDeclare(token: string, args: Record<string, unknown>) {
      const res = await callMcp(
        "tools/call",
        { name: "declare_blocker", arguments: args },
        { token }
      );
      expect(res.status).toBe(200);
      return ToolCallResultSchema.parse(res.body.result);
    }

    function errorCode(result: z.infer<typeof ToolCallResultSchema>): string | undefined {
      const payload = JSON.parse(result.content[0]?.text ?? "{}") as {
        error?: { code?: string; message?: string };
      };
      return payload.error?.code;
    }

    const notLeased = await callDeclare(holder.token, {
      workItemId: item.id,
      fencingToken: 1,
      reason: "Missing credential",
    });
    expect(notLeased.isError).toBe(true);
    expect(errorCode(notLeased)).toBe("INVALID_TRANSITION");

    const emptyReason = await callDeclare(holder.token, {
      workItemId: item.id,
      fencingToken: 1,
      reason: "   ",
    });
    expect(emptyReason.isError).toBe(true);
    expect(emptyReason.content[0]?.text ?? "").toContain(
      "Input validation error: Invalid arguments for tool declare_blocker"
    );

    const missingScope = await callDeclare(reader.token, {
      workItemId: item.id,
      fencingToken: 1,
      reason: "Missing credential",
    });
    expect(missingScope.isError).toBe(true);
    expect(errorCode(missingScope)).toBe("FORBIDDEN");

    const lease = await stub.claimTask({ workItemId: item.id, actorId: holder.actor.id });
    const before = await stub.getLeaseSnapshot(item.id);
    expect(before?.status).toBe("leased");
    expect(before?.attemptsUsed).toBe(0);
    const attemptsBefore = before?.attemptsUsed ?? -1;
    const tokenBefore = before?.activeFencingToken ?? -1;

    const stale = await callDeclare(holder.token, {
      workItemId: item.id,
      fencingToken: 999,
      reason: "Missing credential",
    });
    expect(stale.isError).toBe(true);
    expect(errorCode(stale)).toBe("STALE_FENCING_TOKEN");

    const otherActor = await callDeclare(otherWriter.token, {
      workItemId: item.id,
      fencingToken: lease.fencingToken,
      reason: "Missing credential",
    });
    expect(otherActor.isError).toBe(true);
    expect(errorCode(otherActor)).toBe("FORBIDDEN");
    expect(otherActor.content[0]?.text ?? "").toContain("Lease is held by a different actor");

    const declared = await callMcpTool(
      "declare_blocker",
      {
        workItemId: item.id,
        fencingToken: lease.fencingToken,
        reason: "  Missing API credential  ",
      },
      McpDeclareBlockerOutputSchema,
      holder.token
    );
    expect(declared.status).toBe("blocked");

    const after = await stub.getLeaseSnapshot(item.id);
    expect(after?.status).toBe("blocked");
    expect(after?.attemptsUsed).toBe(attemptsBefore);
    expect(after?.activeLeaseActorId).toBeNull();
    expect(after?.leaseExpiresAt).toBeNull();
    expect(after?.activeFencingToken).toBe(tokenBefore);

    const events = await env.DB.prepare(
      "SELECT event_type, payload_json FROM project_events WHERE work_item_id = ? ORDER BY seq DESC"
    )
      .bind(item.id)
      .all<{ event_type: string; payload_json: string }>();
    const transition = events.results.find((row) => row.event_type === "work_item_transitioned");
    const payload = JSON.parse(transition?.payload_json ?? "{}") as {
      toStatus?: string;
      reason?: string;
      cause?: string;
    };
    expect(payload.toStatus).toBe("blocked");
    expect(payload.reason).toBe("Missing API credential");
    expect(payload.cause).toBe("declare_blocker");

    const alreadyBlocked = await callDeclare(holder.token, {
      workItemId: item.id,
      fencingToken: lease.fencingToken,
      reason: "Still missing",
    });
    expect(alreadyBlocked.isError).toBe(true);
    expect(errorCode(alreadyBlocked)).toBe("INVALID_TRANSITION");
  });
});
