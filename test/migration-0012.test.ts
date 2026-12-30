import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { initializeProjectCoordinatorSchema } from "../src/do/schema";

const TableInfoRowSchema = z.object({
  name: z.string(),
  notnull: z.number(),
});

const IndexInfoRowSchema = z.object({
  seqno: z.number(),
  cid: z.number(),
  name: z.string(),
});

const IndexMasterRowSchema = z.object({
  name: z.string(),
  sql: z.string(),
});

describe("migration 0012_usage_effort and DO schema upgrade", () => {
  it("adds nullable effort column and composite model index to agent_usage_events", async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    const pre0012 = migrations.filter((migration) => migration.name < "0012_");
    const mig0012 = migrations.filter((migration) => migration.name.startsWith("0012_"));

    expect(pre0012.length).toBeGreaterThan(0);
    expect(mig0012).toHaveLength(1);

    await applyD1Migrations(env.DB, pre0012);
    await applyD1Migrations(env.DB, mig0012);

    const colsRes = await env.DB.prepare("PRAGMA table_info(agent_usage_events)").all();
    const effortCol = colsRes.results
      .map((row) => TableInfoRowSchema.parse(row))
      .find((col) => col.name === "effort");
    expect(effortCol).toEqual({ name: "effort", notnull: 0 });

    const rawIndex = await env.DB.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_agent_usage_events_project_model'"
    ).first();
    const indexRow = IndexMasterRowSchema.parse(rawIndex);
    expect(indexRow.name).toBe("idx_agent_usage_events_project_model");

    const infoRes = await env.DB.prepare(
      "PRAGMA index_info(idx_agent_usage_events_project_model)"
    ).all();
    const columns = infoRes.results
      .map((row) => IndexInfoRowSchema.parse(row))
      .sort((a, b) => a.seqno - b.seqno)
      .map((row) => row.name);
    expect(columns).toEqual(["project_id", "runtime", "model", "effort"]);
  });

  it("idempotently upgrades legacy DO agent_usage_events and worker_clients tables", async () => {
    const stub = env.PROJECT_COORDINATOR.getByName("legacy-upgrade-projz-68");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE IF EXISTS agent_usage_events");
      sql.exec("DROP TABLE IF EXISTS worker_clients");

      sql.exec(`
        CREATE TABLE agent_usage_events (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          work_item_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          role TEXT NOT NULL,
          runtime TEXT NOT NULL,
          model TEXT,
          review_focus TEXT,
          turns_delta INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd_delta REAL NOT NULL DEFAULT 0.0,
          cost_source TEXT NOT NULL,
          source TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (work_item_id, run_id)
        );
        CREATE TABLE worker_clients (
          client_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          actor_display_name TEXT NOT NULL,
          client_name TEXT NOT NULL,
          hostname TEXT NOT NULL,
          lane TEXT,
          runtime TEXT NOT NULL,
          max_concurrency INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          active_jobs_json TEXT NOT NULL DEFAULT '[]',
          completed_count INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          version TEXT,
          connected_at TEXT NOT NULL,
          last_heartbeat_at TEXT NOT NULL,
          last_heartbeat_ms INTEGER NOT NULL,
          disconnected_at TEXT
        );
      `);

      initializeProjectCoordinatorSchema(sql);
      initializeProjectCoordinatorSchema(sql);

      const usageCols = new Set(
        sql
          .exec("PRAGMA table_info(agent_usage_events)")
          .toArray()
          .map((row) => TableInfoRowSchema.parse(row).name)
      );
      expect(usageCols.has("effort")).toBe(true);

      const workerCols = new Set(
        sql
          .exec("PRAGMA table_info(worker_clients)")
          .toArray()
          .map((row) => TableInfoRowSchema.parse(row).name)
      );
      expect(workerCols.has("model")).toBe(true);
      expect(workerCols.has("effort")).toBe(true);
    });
  });
});
