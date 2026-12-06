import { WorkflowEntrypoint, type WorkflowStep } from "cloudflare:workers";
import type { WorkflowEvent } from "cloudflare:workers";
import { GitHubQueueMessageSchema } from "../domain/schemas";
import type { GitHubQueueMessage } from "../domain/types";
import { reconcileGitHubEvent, type ReconcileResult } from "./reconcile";

/** Durable workflow entrypoint that reconciles queued GitHub webhook events. */
export class PrReconciliationWorkflow extends WorkflowEntrypoint<Env, GitHubQueueMessage> {
  override async run(
    event: Readonly<WorkflowEvent<GitHubQueueMessage>>,
    step: WorkflowStep
  ): Promise<ReconcileResult> {
    const payload = GitHubQueueMessageSchema.parse(event.payload);
    return step.do("reconcile-github-event", async () => {
      return reconcileGitHubEvent(this.env, payload);
    });
  }
}
