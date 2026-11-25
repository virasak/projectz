import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireScope } from "../auth/middleware";
import {
  CreateSubtaskMcpInputSchema,
  McpClaimTaskInputSchema,
  McpClaimTaskOutputSchema,
  McpCreateSubtaskOutputSchema,
  McpGetTaskContextInputSchema,
  McpListReadyTasksInputSchema,
  McpListReadyTasksOutputSchema,
  McpRecordReviewFindingInputSchema,
  McpRecordReviewFindingOutputSchema,
  McpRenewLeaseInputSchema,
  McpRenewLeaseOutputSchema,
  McpRequestHumanApprovalInputSchema,
  McpRequestHumanApprovalOutputSchema,
  McpSaveCheckpointInputSchema,
  McpSaveCheckpointOutputSchema,
  McpSubmitForReviewInputSchema,
  McpSubmitForReviewOutputSchema,
  McpTaskContextOutputSchema,
} from "../domain/schemas";
import type { AuthenticatedActor, VerificationPacket } from "../domain/types";
import { DomainError, parseDomainError } from "../lib/errors";
import { logError } from "../lib/logger";
import { putImmutableJsonArtifact } from "../services/artifacts";
import {
  buildTaskContext,
  getProjectById,
  getWorkItemById,
  listReadyTasks,
} from "../services/work-items";

async function executeMcpTool<TOutput extends object>(
  actor: AuthenticatedActor,
  requiredScope: string,
  handler: () => Promise<TOutput>
) {
  try {
    requireScope(actor, requiredScope);
    const output = await handler();
    return {
      content: [{ type: "text" as const, text: JSON.stringify(output) }],
      structuredContent: output,
    };
  } catch (error) {
    const domainError = parseDomainError(error);
    if (domainError) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              error: {
                code: domainError.code,
                message: domainError.detailMessage,
              },
            }),
          },
        ],
      };
    }

    logError("mcp_tool_unhandled_error", {
      actorId: actor.id,
      error,
    });

    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            error: {
              code: "INTERNAL_ERROR",
              message: error instanceof Error ? error.message : "Unknown error",
            },
          }),
        },
      ],
    };
  }
}

/** Builds a scoped MCP server instance bound to the authenticated actor. */
export function buildMcpServer(env: Env, actor: AuthenticatedActor): McpServer {
  const server = new McpServer({
    name: "agent-pm-control-plane",
    version: "0.1.0",
  });

  server.registerTool(
    "list_ready_tasks",
    {
      description: "List unblocked ready or changes_requested tasks for a project",
      inputSchema: McpListReadyTasksInputSchema,
      outputSchema: McpListReadyTasksOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", async () => {
        const items = await listReadyTasks(env.DB, {
          projectId: args.projectId,
          limit: args.limit,
          type: args.type,
          label: args.label,
        });
        return {
          items: items.map((item) => ({
            id: item.id,
            projectId: item.projectId,
            itemKey: item.itemKey,
            parentId: item.parentId,
            type: item.type,
            title: item.title,
            status: item.status,
            priority: item.priority,
            labels: item.labels,
            budget: item.budget,
            attemptsUsed: item.attemptsUsed,
            fixRoundsUsed: item.fixRoundsUsed,
            turnsUsed: item.turnsUsed,
            costUsdUsed: item.costUsdUsed,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          })),
        };
      })
  );

  server.registerTool(
    "get_task_context",
    {
      description:
        "Retrieve a token-budgeted context bundle for a work item including checkpoints, DAG neighbors, PRs, findings, and artifact URIs",
      inputSchema: McpGetTaskContextInputSchema,
      outputSchema: McpTaskContextOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", () => buildTaskContext(env.DB, args.workItemId))
  );

  server.registerTool(
    "claim_task",
    {
      description: "Atomically lease a ready work item and receive a monotonic fencing token",
      inputSchema: McpClaimTaskInputSchema,
      outputSchema: McpClaimTaskOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:claim", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.claimTask({
          workItemId: args.workItemId,
          actorId: actor.id,
          ttlSeconds: args.ttlSeconds,
        });
      })
  );

  server.registerTool(
    "renew_lease",
    {
      description: "Extend the active lease TTL using the current fencing token",
      inputSchema: McpRenewLeaseInputSchema,
      outputSchema: McpRenewLeaseOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:claim", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.renewLease({
          workItemId: args.workItemId,
          actorId: actor.id,
          fencingToken: args.fencingToken,
          ttlSeconds: args.ttlSeconds,
        });
      })
  );

  server.registerTool(
    "save_checkpoint",
    {
      description:
        "Persist an incremental progress checkpoint, track turn/cost budgets, and optionally upload an immutable JSON artifact",
      inputSchema: McpSaveCheckpointInputSchema,
      outputSchema: McpSaveCheckpointOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        let artifactR2Key: string | null = null;
        if (args.artifactPayload) {
          const stored = await putImmutableJsonArtifact(
            env.ARTIFACTS_BUCKET,
            args.workItemId,
            "checkpoint",
            args.artifactPayload
          );
          artifactR2Key = stored.key;
        }
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        const result = await stub.saveCheckpoint({
          workItemId: args.workItemId,
          actorId: actor.id,
          fencingToken: args.fencingToken,
          summary: args.summary,
          decisions: args.decisions,
          filesTouched: args.filesTouched,
          gitBranch: args.gitBranch,
          gitHeadSha: args.gitHeadSha,
          nextStep: args.nextStep,
          turnsUsedDelta: args.turnsUsedDelta,
          costUsdDelta: args.costUsdDelta,
          artifactR2Key,
        });
        return {
          checkpointId: result.checkpoint.id,
          status: result.status,
          budgetExceeded: result.budgetExceeded,
          artifactR2Key: result.checkpoint.artifactR2Key,
        };
      })
  );

  server.registerTool(
    "submit_for_review",
    {
      description:
        "Submit completed work for review, store verification packet in R2, link PR metadata, and enforce trust-boundary approval gates",
      inputSchema: McpSubmitForReviewInputSchema,
      outputSchema: McpSubmitForReviewOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        let verificationR2Key: string | null = null;
        const combinedFiles = new Set<string>(args.filesChanged ?? []);

        if (args.verificationPacket) {
          for (const file of args.verificationPacket.filesChanged) {
            combinedFiles.add(file);
          }
          const packet: VerificationPacket = {
            workItemId: workItem.id,
            itemKey: workItem.itemKey,
            actorId: actor.id,
            fencingToken: args.fencingToken,
            summary: args.verificationPacket.summary,
            testsRun: args.verificationPacket.testsRun,
            filesChanged: args.verificationPacket.filesChanged,
            diffSummary: args.verificationPacket.diffSummary,
            artifacts: args.verificationPacket.artifacts,
            createdAt: new Date().toISOString(),
          };
          const stored = await putImmutableJsonArtifact(
            env.ARTIFACTS_BUCKET,
            workItem.id,
            "verification",
            packet
          );
          verificationR2Key = stored.key;
        }

        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        const result = await stub.submitForReview({
          workItemId: args.workItemId,
          actorId: actor.id,
          fencingToken: args.fencingToken,
          summary: args.summary,
          filesChanged: [...combinedFiles],
          verificationR2Key,
          pullRequest: args.pullRequest,
        });

        return {
          status: result.status,
          approvalGateId: result.approvalGateId,
          matchedTrustBoundaryFiles: result.matchedTrustBoundaryFiles,
          verificationR2Key,
        };
      })
  );

  server.registerTool(
    "record_review_finding",
    {
      description:
        "Record an independent code review finding and enforce actor separation and fix-round limits",
      inputSchema: McpRecordReviewFindingInputSchema,
      outputSchema: McpRecordReviewFindingOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "reviews:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        const result = await stub.recordReviewFinding({
          workItemId: args.workItemId,
          actorId: actor.id,
          actorRole: actor.role,
          verdict: args.verdict,
          filePath: args.filePath,
          lineNumber: args.lineNumber,
          severity: args.severity,
          body: args.body,
        });
        return {
          findingId: result.finding.id,
          status: result.status,
          fixRoundsUsed: result.fixRoundsUsed,
        };
      })
  );

  server.registerTool(
    "request_human_approval",
    {
      description:
        "Pause work and request an explicit human approval gate without consuming an attempt budget",
      inputSchema: McpRequestHumanApprovalInputSchema,
      outputSchema: McpRequestHumanApprovalOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "approvals:request", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        const result = await stub.requestHumanApproval({
          workItemId: args.workItemId,
          actorId: actor.id,
          fencingToken: args.fencingToken,
          gateType: args.gateType,
          reason: args.reason,
        });
        return {
          gateId: result.gate.id,
          status: result.status,
        };
      })
  );

  server.registerTool(
    "create_subtask",
    {
      description: "Create a child work item under an existing parent work item",
      inputSchema: CreateSubtaskMcpInputSchema,
      outputSchema: McpCreateSubtaskOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:create", async () => {
        const [project, parent] = await Promise.all([
          getProjectById(env.DB, args.projectId),
          getWorkItemById(env.DB, args.parentId),
        ]);
        if (parent.projectId !== project.id) {
          throw new DomainError(
            "BAD_REQUEST",
            "Parent work item belongs to a different project"
          );
        }
        const stub = env.PROJECT_COORDINATOR.getByName(project.id);
        const created = await stub.registerWorkItem({
          projectId: project.id,
          projectKey: project.key,
          parentId: parent.id,
          type: args.type,
          title: args.title,
          specMarkdown: args.specMarkdown,
          acceptanceCriteria: args.acceptanceCriteria ?? [],
          priority: args.priority,
          targetRepoId: args.targetRepoId ?? null,
          labels: args.labels,
          budget: project.defaultBudget,
          trustBoundaryGlobs: project.trustBoundaryGlobs,
          blockerIds: args.blockerIds,
          createdBy: actor.id,
        });
        return {
          id: created.id,
          itemKey: created.itemKey,
          status: created.status,
        };
      })
  );

  return server;
}

/** Handles authenticated HTTP requests to `/mcp` using stateless Streamable HTTP MCP transport. */
export function handleMcpRequest(
  request: Request,
  env: Env,
  actor: AuthenticatedActor
): Promise<Response> {
  const handler = createMcpHandler(() => buildMcpServer(env, actor), {
    route: "/mcp",
    corsOptions: false,
    allowedOriginHostnames: "*",
    authContext: {
      props: {
        actorId: actor.id,
        role: actor.role,
      },
    },
  });
  return handler.fetch(request);
}
