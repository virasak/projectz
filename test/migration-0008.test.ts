import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const IndexMasterRowSchema = z.object({
  name: z.string(),
  sql: z.string(),
});

const IndexInfoRowSchema = z.object({
  seqno: z.number(),
  cid: z.number(),
  name: z.string(),
});

const TableRowSchema = z.object({
  name: z.string(),
});

const EXPECTED_INDEXES = [
  {
    name: "idx_project_events_project_work_item_seq",
    columns: ["project_id", "work_item_id", "seq"],
    sqlFragment: /seq\s+DESC/i,
  },
  {
    name: "idx_role_messages_project_work_item_created",
    columns: ["project_id", "work_item_id", "created_at"],
    sqlFragment: /created_at\s+DESC/i,
  },
  {
    name: "idx_pull_request_links_repo_head_sha",
    columns: ["repo_id", "head_sha"],
  },
  {
    name: "idx_review_verdicts_item_focus_sha",
    columns: ["work_item_id", "focus", "reviewed_sha"],
  },
  {
    name: "idx_work_items_parent_id",
    columns: ["parent_id"],
  },
  {
    name: "idx_project_repositories_project_id",
    columns: ["project_id"],
  },
] as const;

describe("migration 0008_composite_indexes", () => {
  it("adds composite indexes, drops duplicate user_code index, preserves UNIQUE constraint, and keeps webhook table", async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    const pre0008 = migrations.filter((migration) => migration.name < "0008_");
    const mig0008 = migrations.filter((migration) => migration.name.startsWith("0008_"));

    expect(pre0008.length).toBeGreaterThan(0);
    expect(mig0008).toHaveLength(1);

    await applyD1Migrations(env.DB, pre0008);
    await applyD1Migrations(env.DB, mig0008);

    for (const expected of EXPECTED_INDEXES) {
      const rawIndex = await env.DB.prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = ?"
      )
        .bind(expected.name)
        .first();
      const indexRow = IndexMasterRowSchema.parse(rawIndex);
      expect(indexRow.name).toBe(expected.name);
      if ("sqlFragment" in expected) {
        expect(indexRow.sql).toMatch(expected.sqlFragment);
      }

      const infoRes = await env.DB.prepare(`PRAGMA index_info(${expected.name})`).all();
      const columns = infoRes.results
        .map((row) => IndexInfoRowSchema.parse(row))
        .sort((a, b) => a.seqno - b.seqno)
        .map((row) => row.name);
      expect(columns).toEqual([...expected.columns]);
    }

    const droppedIndex = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_worker_device_enrollments_user_code'"
    ).first();
    expect(droppedIndex).toBeNull();

    const now = "2026-01-03T00:00:00.000Z";
    const insertEnrollment = (id: string, deviceCodeHash: string, userCode: string) =>
      env.DB.prepare(
        `INSERT INTO worker_device_enrollments (
          id, device_code_hash, user_code, status, public_key_spki,
          public_key_fingerprint, device_name, hostname, requested_role,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'pending', 'spki', 'fp', 'dev', 'host', 'builder', ?, ?, ?)`
      )
        .bind(id, deviceCodeHash, userCode, now, now, now)
        .run();

    await insertEnrollment("enroll-1", "hash-1", "ABCD-1234");
    await expect(
      insertEnrollment("enroll-2", "hash-2", "ABCD-1234")
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    const webhookTable = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'github_webhook_deliveries'"
    ).first();
    expect(TableRowSchema.parse(webhookTable)).toEqual({
      name: "github_webhook_deliveries",
    });
  });
});
