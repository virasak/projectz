import { z } from "zod";
import { parseJsonWithSchema } from "../lib/json";
import { logError, logWarn } from "../lib/logger";
import {
  computeD1OutboxBackoffMs,
  D1_OUTBOX_MAX_ATTEMPTS,
  type D1OutboxDeadLetterReason,
  D1OutboxRowIdSchema,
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

interface DeadLetterOutboxInput {
  originalOutboxId: number;
  workItemId: string | null;
  statementsJson: string;
  broadcastJson: string | null;
  attempts: number;
  reason: D1OutboxDeadLetterReason;
  lastError: string;
  createdAt: string;
  deadLetteredAt: string;
}

function deadLetterOutboxRowSync(deps: D1OutboxDeps, input: DeadLetterOutboxInput): void {
  deps.ctx.storage.transactionSync(() => {
    deps.ctx.storage.sql.exec(
      `INSERT INTO d1_sync_outbox_dead_letter (
        original_outbox_id, work_item_id, statements_json, broadcast_json,
        attempts, reason, last_error, created_at, dead_lettered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.originalOutboxId,
      input.workItemId,
      input.statementsJson,
      input.broadcastJson,
      input.attempts,
      input.reason,
      input.lastError,
      input.createdAt,
      input.deadLetteredAt
    );
    deps.ctx.storage.sql.exec("DELETE FROM d1_sync_outbox WHERE id = ?", input.originalOutboxId);
  });
}

function fallbackOutboxColumns(
  rawRow: unknown,
  nowMs: number
): {
  workItemId: string | null;
  statementsJson: string;
  broadcastJson: string | null;
  createdAt: string;
} {
  const recordParsed = z.record(z.string(), z.unknown()).safeParse(rawRow);
  const record = recordParsed.success ? recordParsed.data : {};
  const broadcastValue = record.broadcast_json;
  return {
    workItemId: typeof record.work_item_id === "string" ? record.work_item_id : null,
    statementsJson: typeof record.statements_json === "string" ? record.statements_json : "",
    broadcastJson:
      typeof broadcastValue === "string" || broadcastValue === null ? broadcastValue : null,
    createdAt:
      typeof record.created_at === "string" ? record.created_at : new Date(nowMs).toISOString(),
  };
}

export async function flushD1SyncOutbox(deps: D1OutboxDeps, nowMs: number): Promise<void> {
  await deps.enqueueD1Sync(async () => {
    const rows = deps.ctx.storage.sql
      .exec("SELECT * FROM d1_sync_outbox ORDER BY id ASC LIMIT 100")
      .toArray();
    const deadLetteredAt = new Date(nowMs).toISOString();

    for (const rawRow of rows) {
      const parsed = D1OutboxRowSchema.safeParse(rawRow);
      if (!parsed.success) {
        const idParsed = D1OutboxRowIdSchema.safeParse(rawRow);
        const outboxId = idParsed.success ? idParsed.data.id : null;
        logError("d1_outbox_row_invalid_schema", {
          outboxId,
          issueCount: parsed.error.issues.length,
          error: parsed.error,
        });
        if (idParsed.success) {
          const fallback = fallbackOutboxColumns(rawRow, nowMs);
          deadLetterOutboxRowSync(deps, {
            originalOutboxId: idParsed.data.id,
            workItemId: fallback.workItemId,
            statementsJson: fallback.statementsJson,
            broadcastJson: fallback.broadcastJson,
            attempts: 1,
            reason: "malformed_outbox_row",
            lastError: formatOutboxError(parsed.error),
            createdAt: fallback.createdAt,
            deadLetteredAt,
          });
        }
        continue;
      }

      const row = parsed.data;
      if (row.next_retry_at_ms > nowMs) {
        break;
      }

      let statements: D1OutboxStatement[];
      try {
        statements = parseJsonWithSchema(
          row.statements_json,
          D1OutboxStatementsSchema,
          "d1_sync_outbox.statements_json"
        );
      } catch (error) {
        const attempts = row.attempts + 1;
        deadLetterOutboxRowSync(deps, {
          originalOutboxId: row.id,
          workItemId: row.work_item_id,
          statementsJson: row.statements_json,
          broadcastJson: row.broadcast_json,
          attempts,
          reason: "malformed_statements_json",
          lastError: formatOutboxError(error),
          createdAt: row.created_at,
          deadLetteredAt,
        });
        logError("d1_outbox_dead_lettered", {
          outboxId: row.id,
          workItemId: row.work_item_id,
          reason: "malformed_statements_json",
          attempts,
          error,
        });
        continue;
      }

      let broadcastPayload: Record<string, unknown> | null = null;
      let broadcastError: unknown = null;
      if (row.broadcast_json !== null) {
        try {
          broadcastPayload = parseJsonWithSchema(
            row.broadcast_json,
            DetailsRecordSchema,
            "d1_sync_outbox.broadcast_json"
          );
        } catch (error) {
          broadcastError = error;
        }
      }

      try {
        await executeD1OutboxStatements(deps.env, statements);
      } catch (error) {
        const nextAttempts = row.attempts + 1;
        if (nextAttempts >= D1_OUTBOX_MAX_ATTEMPTS) {
          deadLetterOutboxRowSync(deps, {
            originalOutboxId: row.id,
            workItemId: row.work_item_id,
            statementsJson: row.statements_json,
            broadcastJson: row.broadcast_json,
            attempts: nextAttempts,
            reason: "max_attempts_exceeded",
            lastError: formatOutboxError(error),
            createdAt: row.created_at,
            deadLetteredAt,
          });
          logError("d1_outbox_dead_lettered", {
            outboxId: row.id,
            workItemId: row.work_item_id,
            reason: "max_attempts_exceeded",
            attempts: nextAttempts,
            error,
          });
          continue;
        }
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

      if (broadcastError !== null) {
        const attempts = row.attempts + 1;
        deadLetterOutboxRowSync(deps, {
          originalOutboxId: row.id,
          workItemId: row.work_item_id,
          statementsJson: row.statements_json,
          broadcastJson: row.broadcast_json,
          attempts,
          reason: "malformed_broadcast_json",
          lastError: formatOutboxError(broadcastError),
          createdAt: row.created_at,
          deadLetteredAt,
        });
        logError("d1_outbox_broadcast_malformed", {
          outboxId: row.id,
          workItemId: row.work_item_id,
          error: broadcastError,
        });
        continue;
      }

      deps.ctx.storage.sql.exec("DELETE FROM d1_sync_outbox WHERE id = ?", row.id);
      if (broadcastPayload !== null) {
        deps.broadcast(broadcastPayload);
      }
    }
  });
}
