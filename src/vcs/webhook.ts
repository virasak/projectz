import { parseDomainError } from "../lib/errors";
import { logError, logInfo } from "../lib/logger";
import { getVcsProviderAdapter } from "./registry";
import { getResolvedProjectVcsConfig } from "./settings";
import type {
  ResolvedProjectVcsConfig,
  VcsProviderAdapter,
  VcsWebhookVerifyResult,
} from "./types";

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

async function verifyWithAdapter(opts: {
  adapter: VcsProviderAdapter;
  request: Request;
  rawBody: ArrayBuffer;
  projectId: string;
  integration: ResolvedProjectVcsConfig;
}): Promise<VcsWebhookVerifyResult | null> {
  if (!opts.integration.enabled || opts.integration.provider !== opts.adapter.id) {
    return null;
  }
  return opts.adapter.verifyAndParseWebhook({
    request: opts.request,
    rawBody: opts.rawBody,
    projectId: opts.projectId,
    integration: opts.integration,
  });
}

/** Handles `POST /webhooks/projects/:projectId/:provider` with signature check, D1 dedup, and queue publish. */
export async function handleProjectVcsWebhook(
  request: Request,
  env: Env,
  projectId: string,
  providerParam: string
): Promise<Response> {
  const adapter = getVcsProviderAdapter(providerParam);
  if (!adapter) {
    return jsonResponse(
      { error: { code: "NOT_FOUND", message: `Unknown VCS provider '${providerParam}'` } },
      404
    );
  }

  let integration: ResolvedProjectVcsConfig;
  try {
    integration = await getResolvedProjectVcsConfig(env, projectId, {
      decrypt: ["webhookSecret"],
    });
  } catch (error) {
    const domainError = parseDomainError(error);
    if (domainError?.code === "NOT_FOUND") {
      return jsonResponse(
        { error: { code: domainError.code, message: domainError.detailMessage } },
        domainError.statusCode
      );
    }
    logError("vcs_webhook_config_unavailable", {
      projectId,
      provider: adapter.id,
      error,
    });
    return jsonResponse(
      {
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "Webhook verification is temporarily unavailable",
        },
      },
      503
    );
  }

  const rawBody = await request.arrayBuffer();
  const verifyResult = await verifyWithAdapter({
    adapter,
    request,
    rawBody,
    projectId,
    integration,
  });

  if (!verifyResult) {
    return jsonResponse(
      {
        error: {
          code: "NOT_FOUND",
          message: `VCS provider '${adapter.id}' is not enabled for project '${projectId}'`,
        },
      },
      404
    );
  }

  if (!verifyResult.ok) {
    const errorPayload: {
      code: string;
      message: string;
      issues?: unknown;
    } = {
      code: verifyResult.code,
      message: verifyResult.message,
    };
    if (verifyResult.issues !== undefined) {
      errorPayload.issues = verifyResult.issues;
    }
    return jsonResponse({ error: errorPayload }, verifyResult.status);
  }

  const receivedAt = new Date().toISOString();
  const insertResult = await env.DB.prepare(
    "INSERT OR IGNORE INTO vcs_webhook_deliveries (project_id, provider, delivery_id, event_type, received_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(projectId, adapter.id, verifyResult.deliveryId, verifyResult.eventType, receivedAt)
    .run();

  if ((insertResult.meta.changes ?? 0) === 0) {
    logInfo("vcs_webhook_duplicate", {
      projectId,
      provider: adapter.id,
      deliveryId: verifyResult.deliveryId,
      eventType: verifyResult.eventType,
    });
    return jsonResponse({ ok: true, duplicate: true }, 200);
  }

  if (!verifyResult.message) {
    logInfo("vcs_webhook_ignored", {
      projectId,
      provider: adapter.id,
      deliveryId: verifyResult.deliveryId,
      eventType: verifyResult.eventType,
    });
    return jsonResponse(
      { ok: true, accepted: false, ignored: true, deliveryId: verifyResult.deliveryId },
      200
    );
  }

  try {
    await env.VCS_EVENTS_QUEUE.send(verifyResult.message);
  } catch (error) {
    await env.DB.prepare(
      "DELETE FROM vcs_webhook_deliveries WHERE project_id = ? AND provider = ? AND delivery_id = ?"
    )
      .bind(projectId, adapter.id, verifyResult.deliveryId)
      .run();
    logError("vcs_webhook_enqueue_failed", {
      projectId,
      provider: adapter.id,
      deliveryId: verifyResult.deliveryId,
      eventType: verifyResult.eventType,
      error,
    });
    throw error;
  }

  logInfo("vcs_webhook_accepted", {
    projectId,
    provider: adapter.id,
    deliveryId: verifyResult.deliveryId,
    eventType: verifyResult.eventType,
    kind: verifyResult.message.kind,
  });

  return jsonResponse({ ok: true, accepted: true, deliveryId: verifyResult.deliveryId }, 202);
}
