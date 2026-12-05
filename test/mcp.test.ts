import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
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

describe("Remote MCP server (/mcp)", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("initializes, lists all 18 tools, enforces Bearer auth scopes, and executes core tools", async () => {
    const project = await seedProject({
      key: "MCP",
      trustBoundaryGlobs: ["src/auth/**"],
    });
    const repo = await addProjectRepository(env.DB, project.id, {
      githubOwner: "acme",
      githubRepo: "mcp-repo",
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
      "claim_task",
      "create_subtask",
      "create_work_item",
      "get_boot_report",
      "get_task_context",
      "list_ready_tasks",
      "pause_for_external",
      "poll_lane_events",
      "record_review_finding",
      "renew_lease",
      "request_human_approval",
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
      { token: builder.token, id: 11 }
    );
    expect(ToolCallResultSchema.parse(forbiddenReview.body.result).isError).toBe(true);
    expect(ToolCallResultSchema.parse(forbiddenReview.body.result).content[0]?.text).toContain(
      "FORBIDDEN"
    );

    const reviewRes = await callMcp(
      "tools/call",
      {
        name: "record_review_finding",
        arguments: {
          workItemId: parentTask.id,
          verdict: "approved",
          severity: "info",
          body: "Looks clean and well tested",
        },
      },
      { token: reviewer.token, id: 12 }
    );
    const reviewData = z
      .object({ findingId: z.string(), status: z.string(), fixRoundsUsed: z.number() })
      .parse(ToolCallResultSchema.parse(reviewRes.body.result).structuredContent);
    expect(reviewData.status).toBe("in_review");
    expect(reviewData.fixRoundsUsed).toBe(0);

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
      { token: builder.token, id: 13 }
    );
    const approvalData = z
      .object({ gateId: z.string(), status: z.string() })
      .parse(ToolCallResultSchema.parse(approvalRes.body.result).structuredContent);
    expect(approvalData.status).toBe("awaiting_human_approval");
  });
});
