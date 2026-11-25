import { DurableObject, WorkflowEntrypoint, WorkflowStep } from "cloudflare:workers";
import type { WorkflowEvent } from "cloudflare:workers";

export class ProjectCoordinatorDO extends DurableObject<Env> {}

export class PrReconciliationWorkflow extends WorkflowEntrypoint<Env, unknown> {
  async run(_event: WorkflowEvent<unknown>, _step: WorkflowStep): Promise<void> {}
}

export default {
  async fetch(_request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
    return new Response("ok");
  },
} satisfies ExportedHandler<Env>;
