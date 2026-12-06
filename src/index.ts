import { createApp } from "./api/routes";
import { sha256Hex } from "./auth/crypto";
import { VcsQueueMessageSchema } from "./domain/schemas";
import { logError, logInfo } from "./lib/logger";

export { ProjectCoordinatorDO } from "./do/ProjectCoordinatorDO";
export { PrReconciliationWorkflow } from "./workflows/PrReconciliationWorkflow";

const WORKFLOW_ID_RE = /^[a-zA-Z0-9_][a-zA-Z0-9-_]{0,99}$/;

async function toWorkflowInstanceId(key: string): Promise<string> {
  if (WORKFLOW_ID_RE.test(key)) {
    return key;
  }
  const digest = await sha256Hex(key);
  return `vcs-${digest}`;
}

function isDuplicateWorkflowError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return /already exists|already_exists|already in use/i.test(error.message);
}

const app = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      const parsedResult = VcsQueueMessageSchema.safeParse(message.body);
      if (!parsedResult.success) {
        logError("vcs_queue_invalid_message", {
          messageId: message.id,
          issues: parsedResult.error.issues,
        });
        message.retry();
        continue;
      }

      const parsed = parsedResult.data;
      const instanceId = await toWorkflowInstanceId(
        `${parsed.projectId}:${parsed.provider}:${parsed.deliveryId}`
      );

      try {
        await env.PR_WORKFLOW.create({
          id: instanceId,
          params: parsed,
        });
        logInfo("vcs_queue_workflow_started", {
          messageId: message.id,
          projectId: parsed.projectId,
          provider: parsed.provider,
          deliveryId: parsed.deliveryId,
          instanceId,
          kind: parsed.kind,
        });
        message.ack();
      } catch (error) {
        if (isDuplicateWorkflowError(error)) {
          logInfo("vcs_queue_workflow_duplicate", {
            messageId: message.id,
            projectId: parsed.projectId,
            provider: parsed.provider,
            deliveryId: parsed.deliveryId,
            instanceId,
            kind: parsed.kind,
          });
          message.ack();
          continue;
        }

        logError("vcs_queue_workflow_create_failed", {
          messageId: message.id,
          projectId: parsed.projectId,
          provider: parsed.provider,
          deliveryId: parsed.deliveryId,
          instanceId,
          kind: parsed.kind,
          error,
        });
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, unknown>;
