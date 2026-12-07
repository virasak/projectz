import { WorkflowEntrypoint, type WorkflowStep } from "cloudflare:workers";
import type { WorkflowEvent } from "cloudflare:workers";
import { VcsQueueMessageSchema } from "../domain/schemas";
import type { VcsQueueMessage } from "../domain/types";
import { reconcileVcsEvent, type ReconcileResult } from "./reconcile";

/** Durable workflow entrypoint that reconciles queued VCS webhook events. */
export class PrReconciliationWorkflow extends WorkflowEntrypoint<Env, VcsQueueMessage> {
  override async run(
    event: Readonly<WorkflowEvent<VcsQueueMessage>>,
    step: WorkflowStep
  ): Promise<ReconcileResult> {
    const payload = VcsQueueMessageSchema.parse(event.payload);
    return step.do("reconcile-vcs-event", () => reconcileVcsEvent(this.env, payload));
  }
}
