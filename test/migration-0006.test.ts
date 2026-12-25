import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { attachActorKeyFingerprints } from "../src/services/device-auth";
import { listActors } from "../src/services/work-items";

const ActorKeyRowSchema = z.object({
  id: z.string(),
  public_key_spki: z.string().nullable(),
  public_key_fingerprint: z.string().nullable(),
});

const TableRowSchema = z.object({
  name: z.string(),
});

describe("migration 0006_worker_device_auth", () => {
  it("preserves existing actors with null key columns and adds worker_device_enrollments", async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    const pre0006 = migrations.filter((migration) => migration.name < "0006_");
    const mig0006 = migrations.filter((migration) => migration.name.startsWith("0006_"));

    expect(pre0006.length).toBeGreaterThan(0);
    expect(mig0006).toHaveLength(1);

    await applyD1Migrations(env.DB, pre0006);

    const createdAt = "2026-01-02T00:00:00.000Z";
    await env.DB.prepare(
      `INSERT INTO actors (
        id, display_name, role, token_hash, token_prefix, token_rotated_at,
        scopes_json, is_active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        "existing-worker",
        "Existing Worker",
        "builder_agent",
        "cafebabe1234",
        "apm_cafe",
        createdAt,
        JSON.stringify(["projects:read", "tasks:read"]),
        1,
        createdAt,
        createdAt
      )
      .run();

    await applyD1Migrations(env.DB, mig0006);

    const rawActor = await env.DB.prepare(
      `SELECT id, public_key_spki, public_key_fingerprint FROM actors WHERE id = ?`
    )
      .bind("existing-worker")
      .first();
    expect(ActorKeyRowSchema.parse(rawActor)).toEqual({
      id: "existing-worker",
      public_key_spki: null,
      public_key_fingerprint: null,
    });

    const tableRaw = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'worker_device_enrollments'`
    ).first();
    expect(TableRowSchema.parse(tableRaw)).toEqual({
      name: "worker_device_enrollments",
    });

    const actors = await attachActorKeyFingerprints(env.DB, await listActors(env.DB));
    expect(actors).toHaveLength(1);
    expect(actors[0]?.id).toBe("existing-worker");
    expect(actors[0]?.publicKeyFingerprint).toBeUndefined();
  });
});
