import { WorkflowEntrypoint, WorkflowStep } from "cloudflare:workers";
import type { WorkflowEvent } from "cloudflare:workers";
import { createApp } from "./api/routes";
import type { GitHubQueueMessage } from "./domain/types";
import { logInfo } from "./lib/logger";

export { ProjectCoordinatorDO } from "./do/ProjectCoordinatorDO";

export class PrReconciliationWorkflow extends WorkflowEntrypoint<Env, unknown> {
  async run(_event: WorkflowEvent<unknown>, _step: WorkflowStep): Promise<void> {}
}

const app = createApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  async queue(batch: MessageBatch<GitHubQueueMessage>): Promise<void> {
    for (const message of batch.messages) {
      logInfo("github_queue_message_received", {
        id: message.id,
        kind: message.body.kind,
      });
      message.ack();
    }
  },
} satisfies ExportedHandler<Env, GitHubQueueMessage>;
