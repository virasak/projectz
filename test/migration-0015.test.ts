import { applyD1Migrations, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { initializeProjectCoordinatorSchema } from "../src/do/schema";

const EnrollmentRoleRowSchema = z.object({
  id: z.string(),
  requested_role: z.string(),
  device_name: z.string(),
});

const WorkerRoleRowSchema = z.object({
  client_id: z.string(),
  role: z.string(),
});

const IndexRowSchema = z.object({
  name: z.string(),
});

describe("migration 0015_triage_worker_role and DO worker role upgrade", () => {
  it("migrates existing pm enrollments to triage, preserves indexes, and rejects pm inserts", async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    const pre0015 = migrations.filter((migration) => migration.name < "0015_");
    const mig0015 = migrations.filter((migration) => migration.name.startsWith("0015_"));

    expect(pre0015.length).toBeGreaterThan(0);
    expect(mig0015).toHaveLength(1);

    await applyD1Migrations(env.DB, pre0015);

    const now = "2027-01-01T00:00:00.000Z";
    const insertEnrollment = (
      id: string,
      deviceCodeHash: string,
      userCode: string,
      deviceName: string,
      requestedRole: string
    ) =>
      env.DB.prepare(
        `INSERT INTO worker_device_enrollments (
          id, device_code_hash, user_code, status, public_key_spki,
          public_key_fingerprint, device_name, hostname, requested_role,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'pending', 'spki', 'fp', ?, 'host', ?, ?, ?, ?)`
      )
        .bind(id, deviceCodeHash, userCode, deviceName, requestedRole, now, now, now)
        .run();

    await insertEnrollment("enr-builder", "hash-b", "BLDR-1111", "Builder", "builder");
    await insertEnrollment("enr-reviewer", "hash-r", "RVWR-2222", "Reviewer", "reviewer");
    await insertEnrollment("enr-pm", "hash-p", "PMMM-3333", "Legacy PM", "pm");

    await applyD1Migrations(env.DB, mig0015);

    const rowsRes = await env.DB.prepare(
      "SELECT id, requested_role, device_name FROM worker_device_enrollments ORDER BY id ASC"
    ).all();
    const rows = rowsRes.results.map((row) => EnrollmentRoleRowSchema.parse(row));
    expect(rows).toEqual([
      { id: "enr-builder", requested_role: "builder", device_name: "Builder" },
      { id: "enr-pm", requested_role: "triage", device_name: "Legacy PM" },
      { id: "enr-reviewer", requested_role: "reviewer", device_name: "Reviewer" },
    ]);

    await expect(
      insertEnrollment("enr-pm-new", "hash-p2", "PMMM-4444", "New PM", "pm")
    ).rejects.toThrow(/CHECK constraint failed/i);

    await insertEnrollment("enr-triage-new", "hash-t", "TRGG-5555", "New Triage", "triage");

    const indexesRes = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'worker_device_enrollments' AND name LIKE 'idx_%' ORDER BY name ASC"
    ).all();
    const indexNames = indexesRes.results.map((row) => IndexRowSchema.parse(row).name);
    expect(indexNames).toEqual([
      "idx_worker_device_enrollments_public_key_fingerprint",
      "idx_worker_device_enrollments_status_expires",
    ]);
  });

  it("idempotently converts worker_clients.role from pm to triage", async () => {
    const stub = env.PROJECT_COORDINATOR.getByName("legacy-role-upgrade-projz-129");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      initializeProjectCoordinatorSchema(sql);

      const nowIso = "2027-01-01T00:00:00.000Z";
      const insertClient = (clientId: string, role: string) => {
        sql.exec(
          `INSERT OR REPLACE INTO worker_clients (
            client_id, project_id, actor_id, actor_display_name, client_name, hostname,
            lane, runtime, max_concurrency, role, status, active_jobs_json,
            completed_count, failed_count, version, connected_at, last_heartbeat_at, last_heartbeat_ms
          ) VALUES (?, 'proj-1', ?, ?, ?, 'host', NULL, 'claude', 1, ?, 'idle', '[]', 0, 0, '1.0.0', ?, ?, 1000)`,
          clientId,
          `actor-${clientId}`,
          clientId,
          clientId,
          role,
          nowIso,
          nowIso
        );
      };

      insertClient("cli-builder", "builder");
      insertClient("cli-reviewer", "reviewer");
      insertClient("cli-pm", "pm");

      initializeProjectCoordinatorSchema(sql);
      initializeProjectCoordinatorSchema(sql);

      const rows = sql
        .exec("SELECT client_id, role FROM worker_clients ORDER BY client_id ASC")
        .toArray()
        .map((row) => WorkerRoleRowSchema.parse(row));
      expect(rows).toEqual([
        { client_id: "cli-builder", role: "builder" },
        { client_id: "cli-pm", role: "triage" },
        { client_id: "cli-reviewer", role: "reviewer" },
      ]);
    });
  });
});
