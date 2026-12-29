import { z } from "zod";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NotificationPreferencesSchema,
  type CreatePushSubscriptionInput,
  type NotificationConfigResponse,
  type NotificationPreferences,
  type PushSubscriptionView,
  type TestPushNotificationInput,
  type TestPushNotificationResponse,
  type TestPushNotificationResult,
  type UpdatePushSubscriptionInput,
  buildBoundedPushPayload,
  classifyBoardEventForNotification,
  validatePushEndpointUrl,
} from "../domain/notifications";
import { ActorScopeSchema, hasScope } from "../domain/schemas";
import type { BoardEvent, WorkItemStatus } from "../domain/types";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";
import { parseJsonWithSchema } from "../lib/json";
import { logWarn } from "../lib/logger";
import {
  type WebPushDeliveryResult,
  type WebPushEnv,
  getVapidConfig,
  sendWebPushNotification,
  validateWebPushClientKeys,
} from "./web-push";

const PushSubscriptionViewRowSchema = z.object({
  id: z.string(),
  project_id: z.string().nullable(),
  endpoint_host: z.string(),
  device_label: z.string(),
  categories_json: z.string(),
  enabled: z.number(),
  failure_count: z.number(),
  last_sent_at: z.string().nullable(),
  last_error: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const PushSubscriptionDeliveryRowSchema = PushSubscriptionViewRowSchema.extend({
  endpoint: z.string(),
  p256dh: z.string(),
  auth: z.string(),
});

const PushSubscriptionDispatchRowSchema = PushSubscriptionDeliveryRowSchema.extend({
  actor_row_id: z.string().nullable(),
  actor_is_active: z.number().nullable(),
  actor_scopes_json: z.string().nullable(),
});

type PushSubscriptionViewRow = z.infer<typeof PushSubscriptionViewRowSchema>;
type PushSubscriptionDeliveryRow = z.infer<typeof PushSubscriptionDeliveryRowSchema>;
type PushSubscriptionDispatchRow = z.infer<typeof PushSubscriptionDispatchRowSchema>;

const VIEW_COLUMNS = `id, project_id, endpoint_host, device_label, categories_json,
  enabled, failure_count, last_sent_at, last_error, created_at, updated_at`;

const DELIVERY_COLUMNS = `${VIEW_COLUMNS}, endpoint, p256dh, auth`;

const DISPATCH_COLUMNS = `ps.id, ps.project_id, ps.endpoint_host, ps.device_label, ps.categories_json,
  ps.enabled, ps.failure_count, ps.last_sent_at, ps.last_error, ps.created_at, ps.updated_at,
  ps.endpoint, ps.p256dh, ps.auth,
  a.id AS actor_row_id, a.is_active AS actor_is_active, a.scopes_json AS actor_scopes_json`;

function canActorReceivePush(row: PushSubscriptionDispatchRow): boolean {
  if (row.actor_row_id === null) {
    return true;
  }
  if (row.actor_is_active !== 1 || row.actor_scopes_json === null) {
    return false;
  }
  try {
    const scopes = parseJsonWithSchema(
      row.actor_scopes_json,
      z.array(ActorScopeSchema),
      `actors.${row.actor_row_id}.scopes_json`
    );
    return hasScope({ scopes }, "tasks:read");
  } catch {
    return false;
  }
}

function mergePreferences(
  base: NotificationPreferences,
  patch?: Partial<NotificationPreferences>
): NotificationPreferences {
  if (!patch) {
    return { ...base };
  }
  return {
    attention: patch.attention ?? base.attention,
    state_change: patch.state_change ?? base.state_change,
    worker: patch.worker ?? base.worker,
  };
}

function parseCategories(raw: string, id: string): NotificationPreferences {
  try {
    return parseJsonWithSchema(raw, NotificationPreferencesSchema, `push_subscriptions.${id}.categories_json`);
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
}

function rowToView(row: PushSubscriptionViewRow): PushSubscriptionView {
  return {
    id: row.id,
    projectId: row.project_id,
    endpointHost: row.endpoint_host,
    deviceLabel: row.device_label,
    categories: parseCategories(row.categories_json, row.id),
    enabled: row.enabled === 1,
    failureCount: row.failure_count,
    lastSentAt: row.last_sent_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function truncateError(error: string | null): string | null {
  if (!error) {
    return null;
  }
  const trimmed = error.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.length > 200 ? `${trimmed.slice(0, 199)}…` : trimmed;
}

async function ensureProjectExists(db: D1Database, projectId: string): Promise<void> {
  const row = await db
    .prepare("SELECT id FROM projects WHERE id = ? LIMIT 1")
    .bind(projectId)
    .first();
  if (!row) {
    throw new DomainError("NOT_FOUND", `Project '${projectId}' not found`);
  }
}

async function recordDeliveryOutcome(
  db: D1Database,
  subscriptionId: string,
  result: WebPushDeliveryResult,
  nowIso: string
): Promise<{ removed: boolean }> {
  if (result.ok) {
    await db
      .prepare(
        `UPDATE push_subscriptions
         SET failure_count = 0, last_sent_at = ?, last_error = NULL, updated_at = ?
         WHERE id = ?`
      )
      .bind(nowIso, nowIso, subscriptionId)
      .run();
    return { removed: false };
  }

  if (result.expired) {
    await db.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(subscriptionId).run();
    return { removed: true };
  }

  await db
    .prepare(
      `UPDATE push_subscriptions
       SET failure_count = failure_count + 1, last_error = ?, updated_at = ?
       WHERE id = ?`
    )
    .bind(truncateError(result.error), nowIso, subscriptionId)
    .run();
  return { removed: false };
}

export function getNotificationConfig(env: WebPushEnv): NotificationConfigResponse {
  const config = getVapidConfig(env);
  return {
    webPushConfigured: config !== null,
    vapidPublicKey: config ? config.publicKey : null,
    defaultCategories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
  };
}

export async function listPushSubscriptions(
  db: D1Database,
  actorId: string
): Promise<PushSubscriptionView[]> {
  const rows = await db
    .prepare(
      `SELECT ${VIEW_COLUMNS}
       FROM push_subscriptions
       WHERE actor_id = ?
       ORDER BY created_at DESC, id DESC`
    )
    .bind(actorId)
    .all();

  return rows.results.map((raw) => rowToView(PushSubscriptionViewRowSchema.parse(raw)));
}

export async function upsertPushSubscription(
  db: D1Database,
  env: WebPushEnv,
  actorId: string,
  input: CreatePushSubscriptionInput
): Promise<PushSubscriptionView> {
  const validated = validatePushEndpointUrl(input.endpoint, env);
  if (!validated.ok) {
    throw new DomainError("BAD_REQUEST", validated.reason);
  }

  const keyCheck = validateWebPushClientKeys(input.keys.p256dh, input.keys.auth);
  if (!keyCheck.ok) {
    throw new DomainError("BAD_REQUEST", keyCheck.reason);
  }

  const projectId = input.projectId ?? null;
  if (projectId !== null) {
    await ensureProjectExists(db, projectId);
  }

  const categories = mergePreferences(DEFAULT_NOTIFICATION_PREFERENCES, input.categories);
  const deviceLabel = input.deviceLabel?.trim() || `Push device (${validated.host})`;
  const nowIso = new Date().toISOString();
  const id = generateUlid();

  const row = await db
    .prepare(
      `INSERT INTO push_subscriptions (
         id, actor_id, project_id, endpoint, endpoint_host, p256dh, auth,
         device_label, categories_json, enabled, failure_count, last_sent_at,
         last_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?, ?)
       ON CONFLICT(actor_id, endpoint) DO UPDATE SET
         project_id = excluded.project_id,
         endpoint_host = excluded.endpoint_host,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         device_label = excluded.device_label,
         categories_json = excluded.categories_json,
         enabled = 1,
         failure_count = 0,
         last_error = NULL,
         updated_at = excluded.updated_at
       RETURNING ${VIEW_COLUMNS}`
    )
    .bind(
      id,
      actorId,
      projectId,
      validated.url.toString(),
      validated.host,
      input.keys.p256dh.trim(),
      input.keys.auth.trim(),
      deviceLabel,
      JSON.stringify(categories),
      nowIso,
      nowIso
    )
    .first();

  if (!row) {
    throw new DomainError("BAD_REQUEST", "Failed to save push subscription");
  }

  return rowToView(PushSubscriptionViewRowSchema.parse(row));
}

export async function updatePushSubscription(
  db: D1Database,
  actorId: string,
  id: string,
  patch: UpdatePushSubscriptionInput
): Promise<PushSubscriptionView> {
  const existingRaw = await db
    .prepare(
      `SELECT ${VIEW_COLUMNS}
       FROM push_subscriptions
       WHERE id = ? AND actor_id = ?
       LIMIT 1`
    )
    .bind(id, actorId)
    .first();

  if (!existingRaw) {
    throw new DomainError("NOT_FOUND", `Push subscription '${id}' not found`);
  }

  const existing = PushSubscriptionViewRowSchema.parse(existingRaw);
  const nextProjectId = patch.projectId !== undefined ? patch.projectId : existing.project_id;
  if (nextProjectId !== null && nextProjectId !== existing.project_id) {
    await ensureProjectExists(db, nextProjectId);
  }

  const nextDeviceLabel = patch.deviceLabel?.trim() || existing.device_label;
  const nextCategories = mergePreferences(
    parseCategories(existing.categories_json, existing.id),
    patch.categories
  );
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
  const nowIso = new Date().toISOString();

  const updatedRaw = await db
    .prepare(
      `UPDATE push_subscriptions
       SET project_id = ?,
           device_label = ?,
           categories_json = ?,
           enabled = ?,
           updated_at = ?
       WHERE id = ? AND actor_id = ?
       RETURNING ${VIEW_COLUMNS}`
    )
    .bind(
      nextProjectId,
      nextDeviceLabel,
      JSON.stringify(nextCategories),
      nextEnabled,
      nowIso,
      id,
      actorId
    )
    .first();

  if (!updatedRaw) {
    throw new DomainError("NOT_FOUND", `Push subscription '${id}' not found`);
  }

  return rowToView(PushSubscriptionViewRowSchema.parse(updatedRaw));
}

export async function deletePushSubscription(
  db: D1Database,
  actorId: string,
  id: string
): Promise<void> {
  const res = await db
    .prepare("DELETE FROM push_subscriptions WHERE id = ? AND actor_id = ?")
    .bind(id, actorId)
    .run();
  if ((res.meta.changes ?? 0) === 0) {
    throw new DomainError("NOT_FOUND", `Push subscription '${id}' not found`);
  }
}

export async function sendTestPushNotification(
  db: D1Database,
  env: WebPushEnv,
  actorId: string,
  input: TestPushNotificationInput,
  fetchImpl: typeof fetch = fetch
): Promise<TestPushNotificationResponse> {
  if (!getVapidConfig(env)) {
    throw new DomainError("BAD_REQUEST", "Web Push is not configured on this server");
  }

  let rows: PushSubscriptionDeliveryRow[];
  if (input.subscriptionId) {
    const raw = await db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS}
         FROM push_subscriptions
         WHERE id = ? AND actor_id = ?
         LIMIT 1`
      )
      .bind(input.subscriptionId, actorId)
      .first();
    if (!raw) {
      throw new DomainError("NOT_FOUND", `Push subscription '${input.subscriptionId}' not found`);
    }
    rows = [PushSubscriptionDeliveryRowSchema.parse(raw)];
  } else {
    const res = await db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS}
         FROM push_subscriptions
         WHERE actor_id = ? AND enabled = 1
         ORDER BY created_at DESC`
      )
      .bind(actorId)
      .all();
    rows = res.results.map((raw) => PushSubscriptionDeliveryRowSchema.parse(raw));
  }

  const nowIso = new Date().toISOString();
  const payload = buildBoundedPushPayload({
    eventId: `test:${generateUlid()}`,
    projectId: "system",
    projectKey: "PROJZ",
    workItemId: null,
    itemKey: null,
    category: "attention",
    urgency: "normal",
    title: "ProjectZ test notification",
    body: "Push notifications are active on this device.",
    tag: "projz:test",
    url: "/",
    requireInteraction: false,
    timestamp: nowIso,
  });

  const outcomes = await Promise.all(
    rows.map(async (row): Promise<TestPushNotificationResult> => {
      const delivery = await sendWebPushNotification(
        {
          id: row.id,
          endpoint: row.endpoint,
          endpointHost: row.endpoint_host,
          p256dh: row.p256dh,
          auth: row.auth,
        },
        payload,
        env,
        fetchImpl
      );
      const { removed } = await recordDeliveryOutcome(db, row.id, delivery, nowIso);
      return {
        subscriptionId: row.id,
        endpointHost: row.endpoint_host,
        ok: delivery.ok,
        status: delivery.status,
        removed,
        error: delivery.error,
      };
    })
  );

  const sent = outcomes.filter((r) => r.ok).length;
  const removed = outcomes.filter((r) => r.removed).length;
  const failed = outcomes.filter((r) => !r.ok && !r.removed).length;

  return {
    ok: sent > 0 && failed === 0,
    sent,
    removed,
    failed,
    results: outcomes,
  };
}

export interface DispatchPushForProjectEventInput {
  event: BoardEvent;
  seq: number;
  projectKey: string;
  itemKey?: string | null;
  fromStatus?: WorkItemStatus | null;
}

export async function dispatchPushForProjectEvent(
  env: WebPushEnv & { DB: D1Database },
  input: DispatchPushForProjectEventInput,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!getVapidConfig(env)) {
    return;
  }

  try {
    const descriptor = classifyBoardEventForNotification(input.event, {
      projectKey: input.projectKey,
      itemKey: input.itemKey,
      fromStatus: input.fromStatus,
    });
    if (!descriptor) {
      return;
    }

    const res = await env.DB.prepare(
      `SELECT ${DISPATCH_COLUMNS}
       FROM push_subscriptions ps
       LEFT JOIN actors a ON a.id = ps.actor_id
       WHERE ps.enabled = 1
         AND (ps.project_id IS NULL OR ps.project_id = ?)
         AND (a.id IS NULL OR a.is_active = 1)`
    )
      .bind(input.event.projectId)
      .all();

    if (res.results.length === 0) {
      return;
    }

    const targets: PushSubscriptionDispatchRow[] = [];
    for (const raw of res.results) {
      const row = PushSubscriptionDispatchRowSchema.parse(raw);
      if (!canActorReceivePush(row)) {
        continue;
      }
      const categories = parseCategories(row.categories_json, row.id);
      if (categories[descriptor.category]) {
        targets.push(row);
      }
    }

    if (targets.length === 0) {
      return;
    }

    const workItemId =
      "workItemId" in input.event && typeof input.event.workItemId === "string"
        ? input.event.workItemId
        : null;
    const itemKey =
      input.itemKey ??
      ("itemKey" in input.event && typeof input.event.itemKey === "string"
        ? input.event.itemKey
        : null);

    const payload = buildBoundedPushPayload({
      eventId: `${input.event.projectId}:${input.seq}`,
      projectId: input.event.projectId,
      projectKey: input.projectKey,
      workItemId,
      itemKey,
      category: descriptor.category,
      urgency: descriptor.urgency,
      title: descriptor.title,
      body: descriptor.body,
      tag: descriptor.tag,
      url: descriptor.url,
      requireInteraction: descriptor.requireInteraction,
      timestamp: input.event.timestamp,
    });

    const nowIso = new Date().toISOString();
    await Promise.allSettled(
      targets.map(async (row) => {
        const delivery = await sendWebPushNotification(
          {
            id: row.id,
            endpoint: row.endpoint,
            endpointHost: row.endpoint_host,
            p256dh: row.p256dh,
            auth: row.auth,
          },
          payload,
          env,
          fetchImpl
        );
        await recordDeliveryOutcome(env.DB, row.id, delivery, nowIso);
      })
    );
  } catch (error) {
    logWarn("push_dispatch_failed", {
      projectId: input.event.projectId,
      eventKind: input.event.kind,
      seq: input.seq,
      error,
    });
  }
}
