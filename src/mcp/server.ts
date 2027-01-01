import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireScope } from "../auth/middleware";
import {
  ClaimReviewResponseSchema,
  CreateSubtaskMcpInputSchema,
  CreateWorkItemMcpInputSchema,
  McpAckRoleMessageInputSchema,
  McpAckRoleMessageOutputSchema,
  McpClaimReviewInputSchema,
  McpClaimTaskInputSchema,
  McpClaimTaskOutputSchema,
  McpCreateSubtaskOutputSchema,
  McpCreateWorkItemOutputSchema,
  McpDeclareBlockerInputSchema,
  McpDeclareBlockerOutputSchema,
  McpGetBootReportInputSchema,
  McpGetBootReportOutputSchema,
  McpGetTaskContextInputSchema,
  McpListConnectedWorkersInputSchema,
  McpListReadyTasksInputSchema,
  McpListReadyTasksOutputSchema,
  McpListReviewTasksInputSchema,
  McpListWorkerLogsInputSchema,
  McpPauseForExternalInputSchema,
  McpPauseForExternalOutputSchema,
  McpPollLaneEventsInputSchema,
  McpPollLaneEventsOutputSchema,
  McpRecordReviewFindingInputSchema,
  McpRecordReviewFindingOutputSchema,
  McpReleaseReviewInputSchema,
  McpRenewLeaseInputSchema,
  McpRenewLeaseOutputSchema,
  McpRenewReviewInputSchema,
  McpRequestHumanApprovalInputSchema,
  McpRequestHumanApprovalOutputSchema,
  McpResumeFromExternalInputSchema,
  McpResumeFromExternalOutputSchema,
  McpSaveCheckpointInputSchema,
  McpSaveCheckpointOutputSchema,
  McpSearchWorkItemsInputSchema,
  McpSearchWorkItemsOutputSchema,
  McpSendRoleMessageInputSchema,
  McpSendRoleMessageOutputSchema,
  McpSubmitForReviewInputSchema,
  McpSubmitForReviewOutputSchema,
  McpSubmitReviewVerdictInputSchema,
  McpSubmitReviewVerdictOutputSchema,
  McpTaskContextOutputSchema,
  McpUpdateWorkItemInputSchema,
  McpUpdateWorkItemOutputSchema,
  ReleaseReviewResponseSchema,
  RenewReviewResponseSchema,
  ReviewTasksResponseSchema,
  WorkerClientsResponseSchema,
  WorkerLogsResponseSchema,
} from "../domain/schemas";
import type { AuthenticatedActor, RequiredScope, WorkItemRecord } from "../domain/types";
import { DomainError, parseDomainError } from "../lib/errors";
import { logError, logWarn } from "../lib/logger";
import { buildWorkItemPermalink } from "../lib/urls";
import {
  ackRoleMessage,
  buildBootReport,
  pollLaneEvents,
  sendRoleMessage,
} from "../services/coordination";
import {
  buildTaskContext,
  getProjectById,
  getWorkItemById,
  getWorkItemByIdOrKey,
  listReadyTasks,
  searchWorkItems,
} from "../services/work-items";
import { maybeMergeWorkItemPullRequest } from "../workflows/reconcile";

function toWorkItemSummary(item: WorkItemRecord, env: { APP_BASE_URL?: string }) {
  return {
    id: item.id,
    projectId: item.projectId,
    itemKey: item.itemKey,
    permalink: buildWorkItemPermalink(env, item.itemKey),
    parentId: item.parentId,
    type: item.type,
    title: item.title,
    status: item.status,
    priority: item.priority,
    labels: item.labels,
    lane: item.lane,
    isBrief: item.isBrief,
    externalWait: item.externalWait,
    budget: item.budget,
    attemptsUsed: item.attemptsUsed,
    fixRoundsUsed: item.fixRoundsUsed,
    turnsUsed: item.turnsUsed,
    costUsdUsed: item.costUsdUsed,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

async function executeMcpTool<TOutput extends object>(
  actor: AuthenticatedActor,
  requiredScope: RequiredScope,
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
              message: "Internal server error",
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
          lane: args.lane,
        });
        return {
          items: items.map((item) => toWorkItemSummary(item, env)),
        };
      })
  );

  server.registerTool(
    "get_task_context",
    {
      description:
        "Retrieve a token-budgeted context bundle for a work item including checkpoints, DAG neighbors, PRs, findings, review verdicts, media, and artifact URIs",
      inputSchema: McpGetTaskContextInputSchema,
      outputSchema: McpTaskContextOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", () =>
        buildTaskContext(env.DB, args.workItemId, env.ARTIFACTS_BUCKET, env)
      )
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
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        const result = await stub.saveCheckpoint({
          workItemId: args.workItemId,
          actorId: actor.id,
          actorRole: actor.role,
          fencingToken: args.fencingToken,
          summary: args.summary,
          decisions: args.decisions,
          filesTouched: args.filesTouched,
          gitBranch: args.gitBranch,
          gitHeadSha: args.gitHeadSha,
          nextStep: args.nextStep,
          turnsUsedDelta: args.turnsUsedDelta,
          costUsdDelta: args.costUsdDelta,
          artifactPayloadJson: args.artifactPayload
            ? JSON.stringify(args.artifactPayload)
            : undefined,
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
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.submitForReview({
          workItemId: args.workItemId,
          actorId: actor.id,
          fencingToken: args.fencingToken,
          summary: args.summary,
          filesChanged: args.filesChanged,
          verificationPacket: args.verificationPacket,
          pullRequest: args.pullRequest,
        });
      })
  );

  server.registerTool(
    "record_review_finding",
    {
      description:
        "Record an independent code review finding and enforce actor separation and fix-round limits. Non-human actors must pass an active reviewLeaseId when the work item is in_review.",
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
          reviewLeaseId: args.reviewLeaseId,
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
        "Pause work and request an explicit human approval gate without consuming an attempt budget. Non-human actors must pass an active reviewLeaseId when the work item is in_review.",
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
          actorRole: actor.role,
          fencingToken: args.fencingToken,
          gateType: args.gateType,
          reason: args.reason,
          reviewLeaseId: args.reviewLeaseId,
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
          lane: args.lane ?? parent.lane ?? null,
          isBrief: args.isBrief ?? false,
          budget: project.defaultBudget,
          trustBoundaryGlobs: project.trustBoundaryGlobs,
          blockerIds: args.blockerIds,
          createdBy: actor.id,
        });
        return {
          id: created.id,
          itemKey: created.itemKey,
          permalink: buildWorkItemPermalink(env, created.itemKey),
          status: created.status,
        };
      })
  );

  server.registerTool(
    "create_work_item",
    {
      description: "Create a new top-level or child work item in a project",
      inputSchema: CreateWorkItemMcpInputSchema,
      outputSchema: McpCreateWorkItemOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:create", async () => {
        const project = await getProjectById(env.DB, args.projectId);
        const stub = env.PROJECT_COORDINATOR.getByName(project.id);
        const created = await stub.registerWorkItem({
          projectId: project.id,
          projectKey: project.key,
          parentId: args.parentId ?? null,
          type: args.type,
          title: args.title,
          specMarkdown: args.specMarkdown,
          acceptanceCriteria: args.acceptanceCriteria ?? [],
          status: args.status,
          priority: args.priority,
          targetRepoId: args.targetRepoId ?? null,
          labels: args.labels,
          lane: args.lane ?? null,
          isBrief: args.isBrief ?? false,
          budget: {
            ...project.defaultBudget,
            ...args.budget,
          },
          trustBoundaryGlobs: project.trustBoundaryGlobs,
          blockerIds: args.blockerIds,
          createdBy: actor.id,
        });
        return {
          id: created.id,
          itemKey: created.itemKey,
          permalink: buildWorkItemPermalink(env, created.itemKey),
          status: created.status,
          lane: created.lane,
          isBrief: created.isBrief,
        };
      })
  );

  server.registerTool(
    "update_work_item",
    {
      description: "Update metadata, lane, brief flag, or status of an existing work item",
      inputSchema: McpUpdateWorkItemInputSchema,
      outputSchema: McpUpdateWorkItemOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:write", async () => {
        const existing = await getWorkItemByIdOrKey(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(existing.projectId);
        const updated = await stub.updateWorkItem({
          workItemId: existing.id,
          actorId: actor.id,
          actorRole: actor.role,
          title: args.title,
          specMarkdown: args.specMarkdown,
          acceptanceCriteria: args.acceptanceCriteria,
          priority: args.priority,
          lane: args.lane,
          labels: args.labels,
          isBrief: args.isBrief,
          status: args.status,
          expectedStatus: args.expectedStatus,
          leaseTtlSeconds: args.leaseTtlSeconds,
          specChangeReason: args.specChangeReason,
          reason: args.reason,
        });
        return {
          workItem: toWorkItemSummary(updated, env),
        };
      })
  );

  server.registerTool(
    "search_work_items",
    {
      description: "Search work items in a project by query text, lane, status, or type",
      inputSchema: McpSearchWorkItemsInputSchema,
      outputSchema: McpSearchWorkItemsOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", async () => {
        const items = await searchWorkItems(env.DB, {
          projectId: args.projectId,
          query: args.query,
          lane: args.lane,
          status: args.status,
          type: args.type,
          includePrs: args.includePrs,
          limit: args.limit,
        });
        return {
          items: items.map((item) => ({
            ...toWorkItemSummary(item, env),
            ...(item.pullRequests
              ? {
                  pullRequests: item.pullRequests.map((pr) => ({
                    id: pr.id,
                    prNumber: pr.prNumber,
                    prUrl: pr.prUrl,
                    branchName: pr.branchName,
                    headSha: pr.headSha,
                    prState: pr.prState,
                    ciStatus: pr.ciStatus,
                  })),
                }
              : {}),
          })),
        };
      })
  );

  server.registerTool(
    "pause_for_external",
    {
      description:
        "Pause a leased or in_progress work item while waiting on an external signal (e.g. CI) without consuming attempts",
      inputSchema: McpPauseForExternalInputSchema,
      outputSchema: McpPauseForExternalOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.pauseForExternal({
          workItemId: args.workItemId,
          actorId: actor.id,
          fencingToken: args.fencingToken,
          externalRef: args.externalRef,
          checkCommand: args.checkCommand,
          remainingWork: args.remainingWork,
          gitHeadSha: args.gitHeadSha,
        });
      })
  );

  server.registerTool(
    "resume_from_external",
    {
      description:
        "Resume an awaiting_external work item to ready, matching POST /api/v1/work-items/:id/resume-external, with no fencing token",
      inputSchema: McpResumeFromExternalInputSchema,
      outputSchema: McpResumeFromExternalOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.resumeFromExternal({
          workItemId: args.workItemId,
          actorId: actor.id,
          outcome: args.outcome,
          reason: args.reason,
        });
      })
  );

  server.registerTool(
    "declare_blocker",
    {
      description:
        "Declare a runtime blocker on the caller's leased or in-progress work item. Releases the lease without incrementing attemptsUsed. Requires the current fencing token and a reason.",
      inputSchema: McpDeclareBlockerInputSchema,
      outputSchema: McpDeclareBlockerOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.declareBlocker({
          workItemId: args.workItemId,
          actorId: actor.id,
          fencingToken: args.fencingToken,
          reason: args.reason,
        });
      })
  );

  server.registerTool(
    "submit_review_verdict",
    {
      description:
        "Record a structured review gate verdict (pass, block, error) with optional findings and SHA-deduped fix rounds. Non-human actors must pass an active reviewLeaseId matching focus and reviewedSha when the work item is in_review.",
      inputSchema: McpSubmitReviewVerdictInputSchema,
      outputSchema: McpSubmitReviewVerdictOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "reviews:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        const result = await stub.submitReviewVerdict({
          workItemId: args.workItemId,
          actorId: actor.id,
          actorRole: actor.role,
          focus: args.focus,
          isAdvisory: args.isAdvisory,
          verdict: args.verdict,
          reviewedSha: args.reviewedSha,
          baseSha: args.baseSha,
          frozenDefaultSha: args.frozenDefaultSha,
          provider: args.provider,
          model: args.model,
          summary: args.summary,
          errorMessage: args.errorMessage,
          findings: args.findings,
          reviewLeaseId: args.reviewLeaseId,
        });
        if (result.verdict.verdict === "pass" && result.status === "in_review") {
          const mergeResult = await maybeMergeWorkItemPullRequest(env, args.workItemId);
          if (mergeResult.merged) {
            return { ...result, status: "done" as const };
          }
        }
        return result;
      })
  );

  server.registerTool(
    "get_boot_report",
    {
      description:
        "Get a Layer 2 boot report prioritizing the role's lane and marking unread role messages as seen",
      inputSchema: McpGetBootReportInputSchema,
      outputSchema: McpGetBootReportOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", async () => {
        const report = await buildBootReport(env.DB, {
          projectId: args.projectId,
          roleId: args.roleId,
          lane: args.lane,
        });
        return {
          projectId: report.projectId,
          roleId: report.roleId,
          lane: report.lane,
          latestEventSeq: report.latestEventSeq,
          countsByStatus: report.countsByStatus,
          readyItems: report.readyItems.map((item) => toWorkItemSummary(item, env)),
          activeItems: report.activeItems.map((item) => toWorkItemSummary(item, env)),
          awaitingExternalItems: report.awaitingExternalItems.map((item) =>
            toWorkItemSummary(item, env)
          ),
          openPullRequests: report.openPullRequests,
          pendingGates: report.pendingGates.map((g) => ({
            id: g.id,
            workItemId: g.workItemId,
            itemKey: g.itemKey,
            permalink: buildWorkItemPermalink(env, g.itemKey),
            workItemTitle: g.workItemTitle,
            gateType: g.gateType,
            reason: g.reason,
            requestedBy: g.requestedBy,
            status: g.status,
            createdAt: g.createdAt,
          })),
          quarantinedItems: report.quarantinedItems.map((item) => toWorkItemSummary(item, env)),
          awaitingSpecApprovalItems: report.awaitingSpecApprovalItems.map((item) =>
            toWorkItemSummary(item, env)
          ),
          unreadMessages: report.unreadMessages,
        };
      })
  );

  server.registerTool(
    "poll_lane_events",
    {
      description:
        "Poll compact project/lane event lines since the role's cursor, skipping seen/archived bus messages",
      inputSchema: McpPollLaneEventsInputSchema,
      outputSchema: McpPollLaneEventsOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", () =>
        pollLaneEvents(env.DB, {
          projectId: args.projectId,
          roleId: args.roleId,
          lane: args.lane,
          afterSeq: args.afterSeq,
          limit: args.limit,
          advanceCursor: args.advanceCursor,
        })
      )
  );

  server.registerTool(
    "send_role_message",
    {
      description: "Send a coordination message to another role on the Layer 2 role bus",
      inputSchema: McpSendRoleMessageInputSchema,
      outputSchema: McpSendRoleMessageOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:write", async () => {
        const message = await sendRoleMessage(env.DB, env, {
          projectId: args.projectId,
          actor,
          fromRole: args.fromRole,
          toRole: args.toRole,
          lane: args.lane ?? null,
          workItemId: args.workItemId ?? null,
          subject: args.subject,
          body: args.body,
        });
        return { message };
      })
  );

  server.registerTool(
    "ack_role_message",
    {
      description: "Acknowledge a Layer 2 role message as seen or archived",
      inputSchema: McpAckRoleMessageInputSchema,
      outputSchema: McpAckRoleMessageOutputSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:write", async () => {
        const message = await ackRoleMessage(env.DB, {
          messageId: args.messageId,
          status: args.status,
        });
        return { message };
      })
  );

  server.registerTool(
    "list_connected_workers",
    {
      description:
        "List worker daemon clients connected to a project over WebSocket, including idle/busy/draining counts and active jobs",
      inputSchema: McpListConnectedWorkersInputSchema,
      outputSchema: WorkerClientsResponseSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", async () => {
        const project = await getProjectById(env.DB, args.projectId);
        const stub = env.PROJECT_COORDINATOR.getByName(project.id);
        return stub.listWorkerClients({
          projectId: project.id,
          includeDisconnected: args.includeDisconnected ?? false,
        });
      })
  );

  server.registerTool(
    "list_worker_logs",
    {
      description:
        "List recent logs and important lifecycle events sent by connected worker daemons, optionally filtered by client, work item, run, kind, level, or stream",
      inputSchema: McpListWorkerLogsInputSchema,
      outputSchema: WorkerLogsResponseSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", async () => {
        const project = await getProjectById(env.DB, args.projectId);
        const stub = env.PROJECT_COORDINATOR.getByName(project.id);
        return stub.listWorkerLogs({
          projectId: project.id,
          clientId: args.clientId,
          workItemId: args.workItemId,
          runId: args.runId,
          kind: args.kind,
          level: args.level,
          stream: args.stream,
          afterId: args.afterId,
          beforeId: args.beforeId,
          limit: args.limit,
        });
      })
  );

  server.registerTool(
    "list_review_tasks",
    {
      description:
        "List in_review work items eligible for review in a given focus, excluding items with active review leases or finalized verdicts",
      inputSchema: McpListReviewTasksInputSchema,
      outputSchema: ReviewTasksResponseSchema,
    },
    (args) =>
      executeMcpTool(actor, "tasks:read", async () => {
        const project = await getProjectById(env.DB, args.projectId);
        const stub = env.PROJECT_COORDINATOR.getByName(project.id);
        return stub.listReviewTasks({
          projectId: project.id,
          focus: args.focus,
          lane: args.lane,
          limit: args.limit,
        });
      })
  );

  server.registerTool(
    "claim_review",
    {
      description:
        "Claim an exclusive time-bounded review lease keyed by (workItemId, focus, reviewedSha) before mutating an in_review work item",
      inputSchema: McpClaimReviewInputSchema,
      outputSchema: ClaimReviewResponseSchema,
    },
    (args) =>
      executeMcpTool(actor, "reviews:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.claimReview({
          workItemId: args.workItemId,
          actorId: actor.id,
          actorRole: actor.role,
          focus: args.focus,
          reviewedSha: args.reviewedSha,
          ttlSeconds: args.ttlSeconds,
        });
      })
  );

  server.registerTool(
    "renew_review",
    {
      description: "Extend the expiration of an active review lease held by the calling actor",
      inputSchema: McpRenewReviewInputSchema,
      outputSchema: RenewReviewResponseSchema,
    },
    (args) =>
      executeMcpTool(actor, "reviews:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.renewReview({
          workItemId: args.workItemId,
          actorId: actor.id,
          actorRole: actor.role,
          leaseId: args.leaseId,
          ttlSeconds: args.ttlSeconds,
        });
      })
  );

  server.registerTool(
    "release_review",
    {
      description: "Release an active review lease without submitting a verdict",
      inputSchema: McpReleaseReviewInputSchema,
      outputSchema: ReleaseReviewResponseSchema,
    },
    (args) =>
      executeMcpTool(actor, "reviews:write", async () => {
        const workItem = await getWorkItemById(env.DB, args.workItemId);
        const stub = env.PROJECT_COORDINATOR.getByName(workItem.projectId);
        return stub.releaseReview({
          workItemId: args.workItemId,
          actorId: actor.id,
          actorRole: actor.role,
          leaseId: args.leaseId,
          reason: args.reason,
        });
      })
  );

  return server;
}

function buildAllowedOriginHostnames(
  request: Request,
  env: { APP_BASE_URL?: string }
): string[] {
  const hostnames = new Set<string>();
  const requestHostname = new URL(request.url).hostname;
  if (requestHostname) {
    hostnames.add(requestHostname);
  }
  const appBaseUrl = env.APP_BASE_URL?.trim();
  if (appBaseUrl) {
    try {
      const parsed = new URL(appBaseUrl);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname) {
        hostnames.add(parsed.hostname);
      }
    } catch (error) {
      logWarn("mcp_invalid_app_base_url", { error });
    }
  }
  return [...hostnames];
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
    allowedOriginHostnames: buildAllowedOriginHostnames(request, env),
    authContext: {
      props: {
        actorId: actor.id,
        role: actor.role,
      },
    },
  });
  return handler.fetch(request);
}
