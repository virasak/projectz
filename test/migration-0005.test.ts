import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { listActors } from "../src/services/work-items";

describe("migration 0005_actor_token_metadata", () => {
  it("preserves legacy actor rows and maps null metadata defaults cleanly", async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    const pre0005 = migrations.filter((migration) => migration.name < "0005_");
    const mig0005 = migrations.filter((migration) => migration.name.startsWith("0005_"));

    expect(pre0005.length).toBeGreaterThan(0);
    expect(mig0005).toHaveLength(1);

    await applyD1Migrations(env.DB, pre0005);

    const createdAt = "2026-01-01T00:00:00.000Z";
    await env.DB.prepare(
      `INSERT INTO actors (
        id, display_name, role, token_hash, scopes_json, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        "legacy-builder",
        "Legacy Builder",
        "builder_agent",
        "deadbeef1234",
        JSON.stringify(["projects:read", "tasks:read"]),
        1,
        createdAt
      )
      .run();

    await env.DB.prepare(
      `INSERT INTO actors (
        id, display_name, role, token_hash, scopes_json, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        "legacy-no-token",
        "Legacy No Token",
        "human",
        null,
        JSON.stringify(["*"]),
        1,
        createdAt
      )
      .run();

    await applyD1Migrations(env.DB, mig0005);

    const actors = await listActors(env.DB);
    expect(actors).toEqual([
      {
        id: "legacy-builder",
        displayName: "Legacy Builder",
        role: "builder_agent",
        scopes: ["projects:read", "tasks:read"],
        isActive: true,
        hasToken: true,
        tokenPrefix: null,
        tokenRotatedAt: null,
        createdAt,
        updatedAt: null,
      },
      {
        id: "legacy-no-token",
        displayName: "Legacy No Token",
        role: "human",
        scopes: ["*"],
        isActive: true,
        hasToken: false,
        tokenPrefix: null,
        tokenRotatedAt: null,
        createdAt,
        updatedAt: null,
      },
    ]);
  });
});
