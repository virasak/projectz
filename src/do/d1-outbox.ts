import { parseJsonWithSchema } from "../lib/json";
import { logWarn } from "../lib/logger";
import {
  computeD1OutboxBackoffMs,
  D1OutboxRowSchema,
  type D1OutboxStatement,
  D1OutboxStatementsSchema,
  DetailsRecordSchema,
  formatOutboxError,
  LastInsertRowIdSchema,
  MinOutboxRetryRowSchema,
} from "./types";

export interface D1OutboxDeps {
  ctx: DurableObjectState;
  env: Env;
  enqueueD1Sync<T>(fn: () => Promise<T>): Promise<T>;
  rescheduleAlarm(): Promise<void>;
  broadcast(payload: Record<string, unknown>): void;
}

export async function executeD1OutboxStatements(
  env: Env,
  statements: D1OutboxStatement[]
): Promise<D1Result[]> {
  const first = statements[0];
  if (!first) {
    return [];
  }
  if (statements.length === 1) {
    const res = await env.DB.prepare(first.sql)
      .bind(...first.params)
      .run();
    return [res];
  }
  return env.DB.batch(statements.map((stmt) => env.DB.prepare(stmt.sql).bind(...stmt.params)));
}

export async function syncD1Statements(
  deps: D1OutboxDeps,
  statements: D1OutboxStatement[],
  options?: {
    workItemId?: string | null;
    broadcastPayload?: Record<string, unknown> | null;
  }
): Promise<{ synced: boolean; outboxId: number | null; results?: D1Result[] }> {
  if (statements.length === 0) {
    return { synced: true, outboxId: null, results: [] };
  }

  const workItemId = options?.workItemId ?? null;
  const broadcastJson =
    options?.broadcastPayload != null ? JSON.stringify(options.broadcastPayload) : null;

  const result = await deps.enqueueD1Sync<{
    synced: boolean;
    outboxId: number | null;
    results?: D1Result[];
  }>(async () => {
    const pendingRows = deps.ctx.storage.sql
      .exec("SELECT next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC LIMIT 1")
      .toArray();
    if (pendingRows.length > 0) {
      const nowMs = Date.now();
      const headRetryAtMs = MinOutboxRetryRowSchema.parse(pendingRows[0]).next_retry_at_ms ?? nowMs;
      deps.ctx.storage.sql.exec(
        `INSERT INTO d1_sync_outbox (
          work_item_id, statements_json, broadcast_json, attempts,
          next_retry_at_ms, last_error, created_at
        ) VALUES (?, ?, ?, 0, ?, NULL, ?)`,
        workItemId,
        JSON.stringify(statements),
        broadcastJson,
        Math.max(nowMs, headRetryAtMs),
        new Date(nowMs).toISOString()
      );
      const idRow = deps.ctx.storage.sql.exec("SELECT last_insert_rowid() AS id").one();
      return { synced: false, outboxId: LastInsertRowIdSchema.parse(idRow).id };
    }

    try {
      const results = await executeD1OutboxStatements(deps.env, statements);
      return { synced: true, outboxId: null, results };
    } catch (error) {
      const nowMs = Date.now();
      logWarn("d1_sync_queued_outbox", {
        workItemId,
        statementCount: statements.length,
        error,
      });
      deps.ctx.storage.sql.exec(
        `INSERT INTO d1_sync_outbox (
          work_item_id, statements_json, broadcast_json, attempts,
          next_retry_at_ms, last_error, created_at
        ) VALUES (?, ?, ?, 1, ?, ?, ?)`,
        workItemId,
        JSON.stringify(statements),
        broadcastJson,
        nowMs + computeD1OutboxBackoffMs(1),
        formatOutboxError(error),
        new Date(nowMs).toISOString()
      );
      const idRow = deps.ctx.storage.sql.exec("SELECT last_insert_rowid() AS id").one();
      return { synced: false, outboxId: LastInsertRowIdSchema.parse(idRow).id };
    }
  });

  if (!result.synced) {
    await deps.rescheduleAlarm();
  }
  return result;
}

export async function flushD1SyncOutbox(deps: D1OutboxDeps, nowMs: number): Promise<void> {
  await deps.enqueueD1Sync(async () => {
    const rows = deps.ctx.storage.sql
      .exec("SELECT * FROM d1_sync_outbox ORDER BY id ASC LIMIT 100")
      .toArray();

    for (const rawRow of rows) {
      const row = D1OutboxRowSchema.parse(rawRow);
      if (row.next_retry_at_ms > nowMs) {
        break;
      }
      const statements = parseJsonWithSchema(
        row.statements_json,
        D1OutboxStatementsSchema,
        "d1_sync_outbox.statements_json"
      );
      try {
        await executeD1OutboxStatements(deps.env, statements);
        deps.ctx.storage.sql.exec("DELETE FROM d1_sync_outbox WHERE id = ?", row.id);
        if (row.broadcast_json) {
          const payload = parseJsonWithSchema(
            row.broadcast_json,
            DetailsRecordSchema,
            "d1_sync_outbox.broadcast_json"
          );
          deps.broadcast(payload);
        }
      } catch (error) {
        const nextAttempts = row.attempts + 1;
        const nextRetryAtMs = Date.now() + computeD1OutboxBackoffMs(nextAttempts);
        logWarn("d1_outbox_flush_failed", {
          outboxId: row.id,
          workItemId: row.work_item_id,
          attempts: nextAttempts,
          nextRetryAtMs,
          error,
        });
        deps.ctx.storage.sql.exec(
          `UPDATE d1_sync_outbox
           SET attempts = ?, next_retry_at_ms = ?, last_error = ?
           WHERE id = ?`,
          nextAttempts,
          nextRetryAtMs,
          formatOutboxError(error),
          row.id
        );
        break;
      }
    }
  });
}
