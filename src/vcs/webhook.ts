import { z } from "zod";
import {
  type VcsWebhookDelivery,
  VcsWebhookDeliverySchema,
} from "../domain/schemas";
import { parseDomainError } from "../lib/errors";
import { parseContentLength, readStreamWithByteLimit } from "../lib/http";
import { logError, logInfo } from "../lib/logger";
import { getVcsProviderAdapter, verifyVcsWebhook } from "./registry";
import { getResolvedProjectVcsConfig } from "./settings";
import type { ResolvedProjectVcsConfig } from "./types";

export const MAX_WEBHOOK_BYTES = 5 * 1024 * 1024;

const WebhookDeliveryRowSchema = z.object({
  provider: z.string().min(1),
  delivery_id: z.string().min(1),
  event_type: z.string().min(1),
  received_at: z.string().min(1),
});

/** Lists accepted webhook dedupe rows for one project, newest first. */
export async function listProjectWebhookDeliveries(
  db: D1Database,
  projectId: string,
  limit: number
): Promise<VcsWebhookDelivery[]> {
  const result = await db
    .prepare(
      `SELECT provider, delivery_id, event_type, received_at
       FROM vcs_webhook_deliveries
       WHERE project_id = ?
       ORDER BY received_at DESC, delivery_id ASC
       LIMIT ?`
    )
    .bind(projectId, limit)
    .all();

  return result.results.map((raw) => {
    const row = WebhookDeliveryRowSchema.parse(raw);
    return VcsWebhookDeliverySchema.parse({
      provider: row.provider,
      deliveryId: row.delivery_id,
      eventType: row.event_type,
      receivedAt: row.received_at,
    });
  });
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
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

  const contentLength = parseContentLength(request.headers.get("Content-Length"));
  if (contentLength !== null && contentLength > MAX_WEBHOOK_BYTES) {
    return jsonResponse(
      {
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: `Webhook payload exceeds ${MAX_WEBHOOK_BYTES} byte limit`,
        },
      },
      413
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

  if (
    integration.provider === "none" ||
    !integration.enabled ||
    integration.provider !== adapter.id
  ) {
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

  let rawBody: ArrayBuffer;
  try {
    rawBody = await readStreamWithByteLimit(request.body, MAX_WEBHOOK_BYTES, "Webhook payload");
  } catch (error) {
    const domainError = parseDomainError(error);
    if (domainError?.code === "PAYLOAD_TOO_LARGE") {
      return jsonResponse(
        { error: { code: domainError.code, message: domainError.detailMessage } },
        domainError.statusCode
      );
    }
    throw error;
  }

  const verifyResult = await verifyVcsWebhook({
    provider: adapter.id,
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
