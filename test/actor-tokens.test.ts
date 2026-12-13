import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { applyTestMigrations, parseJsonResponse, seedActor } from "./helpers";

describe("Actor role token management REST API", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("supports full actor role token lifecycle, scope enforcement, and self-lockout guardrails", async () => {
    const adminSeed = await seedActor({
      id: "admin@example.com",
      displayName: "Admin User",
      role: "human",
      scopes: ["*"],
    });
    const readOnlySeed = await seedActor({
      id: "auditor-1",
      displayName: "Auditor",
      role: "triage_agent",
      scopes: ["actors:read"],
    });
    const noActorScopeSeed = await seedActor({
      id: "builder-no-actors",
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:read"],
    });

    const badCreateWithSlash = await SELF.fetch("https://example.com/api/v1/actors", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSeed.token}`,
      },
      body: JSON.stringify({
        id: "bad/id",
        displayName: "Bad Slash ID",
        role: "builder_agent",
        scopes: ["tasks:read"],
      }),
    });
    expect(badCreateWithSlash.status).toBe(400);

    const createReviewerRes = await SELF.fetch("https://example.com/api/v1/actors", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSeed.token}`,
      },
      body: JSON.stringify({
        id: "rev.one@example.com",
        displayName: "Reviewer One",
        role: "reviewer_agent",
        scopes: ["projects:read", "tasks:read", "reviews:write", "tasks:read"],
      }),
    });
    expect(createReviewerRes.status).toBe(201);
    expect(createReviewerRes.headers.get("Cache-Control")).toBe("no-store");
    const createdRaw: unknown = await createReviewerRes.json();
    const createdReviewer = z
      .object({
        actor: z.object({
          id: z.literal("rev.one@example.com"),
          displayName: z.literal("Reviewer One"),
          role: z.literal("reviewer_agent"),
          scopes: z.array(z.string()),
          isActive: z.literal(true),
          hasToken: z.literal(true),
          tokenPrefix: z.string(),
          tokenRotatedAt: z.string(),
          createdAt: z.string(),
          updatedAt: z.string(),
        }),
        token: z.string(),
      })
      .parse(createdRaw);
    expect(createdReviewer.token.startsWith("apm_")).toBe(true);
    expect(createdReviewer.actor.tokenPrefix).toBe(createdReviewer.token.slice(0, 8));
    expect(createdReviewer.actor.scopes).toEqual(["projects:read", "tasks:read", "reviews:write"]);
    expect("tokenHash" in (createdReviewer.actor as Record<string, unknown>)).toBe(false);
    expect("token_hash" in (createdReviewer.actor as Record<string, unknown>)).toBe(false);

    const forbiddenListRes = await SELF.fetch("https://example.com/api/v1/actors", {
      headers: { Authorization: `Bearer ${noActorScopeSeed.token}` },
    });
    expect(forbiddenListRes.status).toBe(403);

    const forbiddenWriteRes = await SELF.fetch("https://example.com/api/v1/actors", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${readOnlySeed.token}`,
      },
      body: JSON.stringify({
        displayName: "Blocked Create",
        role: "system",
        scopes: ["tasks:read"],
      }),
    });
    expect(forbiddenWriteRes.status).toBe(403);

    const listAllRes = await SELF.fetch("https://example.com/api/v1/actors", {
      headers: { Authorization: `Bearer ${readOnlySeed.token}` },
    });
    expect(listAllRes.status).toBe(200);
    const listAllBody = await parseJsonResponse(
      listAllRes,
      z.object({
        actors: z.array(
          z.object({
            id: z.string(),
            role: z.string(),
            hasToken: z.boolean(),
            tokenPrefix: z.string().nullable(),
          })
        ),
      })
    );
    expect(listAllBody.actors.length).toBe(4);

    const listReviewersRes = await SELF.fetch(
      "https://example.com/api/v1/actors?role=reviewer_agent",
      {
        headers: { Authorization: `Bearer ${readOnlySeed.token}` },
      }
    );
    expect(listReviewersRes.status).toBe(200);
    const listReviewersBody = await parseJsonResponse(
      listReviewersRes,
      z.object({ actors: z.array(z.object({ id: z.string(), role: z.string() })) })
    );
    expect(listReviewersBody.actors.map((a) => a.id)).toEqual(["rev.one@example.com"]);

    const encodedReviewerId = encodeURIComponent("rev.one@example.com");

    const forbiddenPatchRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedReviewerId}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${readOnlySeed.token}`,
        },
        body: JSON.stringify({ displayName: "Nope" }),
      }
    );
    expect(forbiddenPatchRes.status).toBe(403);

    const deactivateRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedReviewerId}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminSeed.token}`,
        },
        body: JSON.stringify({
          displayName: "Reviewer Renamed",
          role: "triage_agent",
          scopes: ["projects:read", "tasks:read", "tasks:write"],
          isActive: false,
        }),
      }
    );
    expect(deactivateRes.status).toBe(200);
    const deactivatedBody = await parseJsonResponse(
      deactivateRes,
      z.object({
        actor: z.object({
          displayName: z.literal("Reviewer Renamed"),
          role: z.literal("triage_agent"),
          scopes: z.array(z.string()),
          isActive: z.literal(false),
        }),
      })
    );
    expect(deactivatedBody.actor.scopes).toEqual(["projects:read", "tasks:read", "tasks:write"]);

    const inactiveAuthRes = await SELF.fetch("https://example.com/api/v1/me", {
      headers: { Authorization: `Bearer ${createdReviewer.token}` },
    });
    expect(inactiveAuthRes.status).toBe(401);

    const reactivateRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedReviewerId}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminSeed.token}`,
        },
        body: JSON.stringify({ isActive: true }),
      }
    );
    expect(reactivateRes.status).toBe(200);

    const reactivatedAuthRes = await SELF.fetch("https://example.com/api/v1/me", {
      headers: { Authorization: `Bearer ${createdReviewer.token}` },
    });
    expect(reactivatedAuthRes.status).toBe(200);

    const rotateRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedReviewerId}/rotate-token`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${adminSeed.token}` },
      }
    );
    expect(rotateRes.status).toBe(200);
    expect(rotateRes.headers.get("Cache-Control")).toBe("no-store");
    const rotatedBody = await parseJsonResponse(
      rotateRes,
      z.object({
        actor: z.object({
          hasToken: z.literal(true),
          tokenPrefix: z.string(),
          tokenRotatedAt: z.string(),
        }),
        token: z.string(),
      })
    );
    expect(rotatedBody.token).not.toBe(createdReviewer.token);
    expect(rotatedBody.actor.tokenPrefix).toBe(rotatedBody.token.slice(0, 8));

    const oldTokenRes = await SELF.fetch("https://example.com/api/v1/me", {
      headers: { Authorization: `Bearer ${createdReviewer.token}` },
    });
    expect(oldTokenRes.status).toBe(401);

    const newTokenRes = await SELF.fetch("https://example.com/api/v1/me", {
      headers: { Authorization: `Bearer ${rotatedBody.token}` },
    });
    expect(newTokenRes.status).toBe(200);

    const revokeRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedReviewerId}/revoke-token`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${adminSeed.token}` },
      }
    );
    expect(revokeRes.status).toBe(200);
    const revokedBody = await parseJsonResponse(
      revokeRes,
      z.object({
        actor: z.object({
          hasToken: z.literal(false),
          tokenPrefix: z.null(),
          tokenRotatedAt: z.null(),
        }),
      })
    );
    expect(revokedBody.actor.hasToken).toBe(false);

    const revokedAuthRes = await SELF.fetch("https://example.com/api/v1/me", {
      headers: { Authorization: `Bearer ${rotatedBody.token}` },
    });
    expect(revokedAuthRes.status).toBe(401);

    const reissueRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedReviewerId}/rotate-token`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${adminSeed.token}` },
      }
    );
    expect(reissueRes.status).toBe(200);
    const reissuedBody = await parseJsonResponse(
      reissueRes,
      z.object({ token: z.string(), actor: z.object({ hasToken: z.literal(true) }) })
    );
    const reissuedAuthRes = await SELF.fetch("https://example.com/api/v1/me", {
      headers: { Authorization: `Bearer ${reissuedBody.token}` },
    });
    expect(reissuedAuthRes.status).toBe(200);

    const encodedAdminId = encodeURIComponent("admin@example.com");
    const selfDeactivateRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedAdminId}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminSeed.token}`,
        },
        body: JSON.stringify({ isActive: false }),
      }
    );
    expect(selfDeactivateRes.status).toBe(409);

    const selfRemoveScopeRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedAdminId}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminSeed.token}`,
        },
        body: JSON.stringify({ scopes: ["actors:read"] }),
      }
    );
    expect(selfRemoveScopeRes.status).toBe(409);

    const selfRevokeRes = await SELF.fetch(
      `https://example.com/api/v1/actors/${encodedAdminId}/revoke-token`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${adminSeed.token}` },
      }
    );
    expect(selfRevokeRes.status).toBe(409);
  });
});
