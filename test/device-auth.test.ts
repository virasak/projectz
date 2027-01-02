import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/api/routes";
import { verifyEd25519Proof } from "../src/auth/device-auth";
import { authenticateRequest } from "../src/auth/middleware";
import {
  ApproveDeviceEnrollmentResponseSchema,
  DEVICE_AUTH_POP_MAX_SKEW_SECONDS,
  DenyDeviceEnrollmentResponseSchema,
  DeviceAuthStartResponseSchema,
  DeviceAuthTokenSuccessResponseSchema,
  DeviceEnrollmentDetailResponseSchema,
  DeviceEnrollmentsListResponseSchema,
  buildDeviceStartMessage,
  buildDeviceTokenMessage,
  computePublicKeyFingerprint,
  encodeBase64Url,
  normalizeUserCode,
} from "../src/domain/device-auth";
import { approveDeviceEnrollment } from "../src/services/device-auth";
import { applyTestMigrations, parseJsonResponse, seedActor, seedProject } from "./helpers";

const TEXT_ENCODER = new TextEncoder();

const ErrorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

interface TestKeyPair {
  privateKey: CryptoKey;
  publicKeySpki: string;
  publicKeyFingerprint: string;
}

const app = createApp();

function prodFetch(input: string, init?: RequestInit): Promise<Response> {
  return Promise.resolve(
    app.fetch(new Request(input, init), { ...env, DEV_BYPASS_AUTH: "false" })
  );
}

async function generateTestEd25519Identity(): Promise<TestKeyPair> {
  const pair = (await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  const spkiBuffer = await crypto.subtle.exportKey("spki", pair.publicKey);
  if (!(spkiBuffer instanceof ArrayBuffer)) {
    throw new Error("Expected ArrayBuffer SPKI key export");
  }
  const spkiBytes = new Uint8Array(spkiBuffer);
  return {
    privateKey: pair.privateKey,
    publicKeySpki: encodeBase64Url(spkiBytes),
    publicKeyFingerprint: await computePublicKeyFingerprint(spkiBytes),
  };
}

async function signMessage(privateKey: CryptoKey, message: string): Promise<string> {
  const raw = TEXT_ENCODER.encode(message);
  const copy = new Uint8Array(new ArrayBuffer(raw.byteLength));
  copy.set(raw);
  const sigBuffer = await crypto.subtle.sign({ name: "Ed25519" }, privateKey, copy);
  return encodeBase64Url(new Uint8Array(sigBuffer));
}

async function startEnrollment(
  identity: TestKeyPair,
  overrides?: {
    deviceName?: string;
    hostname?: string;
    requestedRole?: "builder" | "reviewer";
    requestedProject?: string | null;
    timestamp?: number;
    signature?: string;
    publicKeyFingerprint?: string;
    expiresIn?: number;
  }
) {
  const timestamp = overrides?.timestamp ?? Math.floor(Date.now() / 1000);
  const fingerprint = overrides?.publicKeyFingerprint ?? identity.publicKeyFingerprint;
  const signature =
    overrides?.signature ??
    (await signMessage(identity.privateKey, buildDeviceStartMessage(fingerprint, timestamp)));

  return prodFetch("https://example.com/api/v1/device-auth/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      publicKeySpki: identity.publicKeySpki,
      publicKeyFingerprint: fingerprint,
      timestamp,
      signature,
      deviceName: overrides?.deviceName ?? "MacBook Pro Worker",
      hostname: overrides?.hostname ?? "mbp-dev.local",
      requestedRole: overrides?.requestedRole ?? "builder",
      requestedProject: overrides?.requestedProject ?? null,
      runtime: "agy",
      expiresIn: overrides?.expiresIn,
    }),
  });
}

async function pollToken(
  identity: TestKeyPair,
  deviceCode: string,
  overrides?: {
    timestamp?: number;
    signature?: string;
  }
) {
  const timestamp = overrides?.timestamp ?? Math.floor(Date.now() / 1000);
  const signature =
    overrides?.signature ??
    (await signMessage(identity.privateKey, buildDeviceTokenMessage(deviceCode, timestamp)));

  return prodFetch("https://example.com/api/v1/device-auth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      deviceCode,
      timestamp,
      signature,
    }),
  });
}

describe("RFC 8628 worker device authorization API", () => {
  beforeEach(async () => {
    await applyTestMigrations();
    await env.DB.prepare("DELETE FROM worker_device_enrollments").run();
    await env.DB.prepare("DELETE FROM actors").run();
    await env.DB.prepare("DELETE FROM projects").run();
  });

  it("completes full Ed25519 PoP start, pending/slow-down poll, approve, single-use token exchange, and actor fingerprint listing", async () => {
    const project = await seedProject({ key: "CORE", name: "Core Project" });
    const admin = await seedActor({
      id: "admin@example.com",
      displayName: "Admin",
      role: "human",
      scopes: ["*"],
    });
    const reader = await seedActor({
      id: "reader@example.com",
      displayName: "Reader",
      role: "triage_agent",
      scopes: ["actors:read"],
    });
    const identity = await generateTestEd25519Identity();
    const otherIdentity = await generateTestEd25519Identity();

    const startRes = await startEnrollment(identity, {
      requestedProject: "core",
    });
    expect(startRes.status).toBe(201);
    expect(startRes.headers.get("Cache-Control")).toBe("no-store");
    const started = await parseJsonResponse(startRes, DeviceAuthStartResponseSchema);
    expect(started.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(started.verificationUriComplete).toContain(encodeURIComponent(started.userCode));
    expect(started.publicKeyFingerprint).toBe(identity.publicKeyFingerprint);

    const wrongKeyPoll = await pollToken(otherIdentity, started.deviceCode);
    expect(wrongKeyPoll.status).toBe(401);
    expect(wrongKeyPoll.headers.get("Cache-Control")).toBe("no-store");
    const wrongKeyBody = await parseJsonResponse(wrongKeyPoll, ErrorResponseSchema);
    expect(wrongKeyBody.error.code).toBe("INVALID_PROOF");

    const staleTimestamp = Math.floor(Date.now() / 1000) - (DEVICE_AUTH_POP_MAX_SKEW_SECONDS + 10);
    const stalePoll = await pollToken(identity, started.deviceCode, {
      timestamp: staleTimestamp,
    });
    expect(stalePoll.status).toBe(401);
    expect((await parseJsonResponse(stalePoll, ErrorResponseSchema)).error.code).toBe(
      "INVALID_PROOF"
    );

    const pendingRes = await pollToken(identity, started.deviceCode);
    expect(pendingRes.status).toBe(400);
    expect(pendingRes.headers.get("Cache-Control")).toBe("no-store");
    expect((await parseJsonResponse(pendingRes, ErrorResponseSchema)).error.code).toBe(
      "AUTHORIZATION_PENDING"
    );

    const slowDownRes = await pollToken(identity, started.deviceCode);
    expect(slowDownRes.status).toBe(400);
    expect((await parseJsonResponse(slowDownRes, ErrorResponseSchema)).error.code).toBe(
      "SLOW_DOWN"
    );

    const unauthApprove = await prodFetch(
      `https://example.com/api/v1/device-auth/requests/${started.userCode}/approve`,
      { method: "POST" }
    );
    expect(unauthApprove.status).toBe(401);

    const readOnlyApprove = await prodFetch(
      `https://example.com/api/v1/device-auth/requests/${started.userCode}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${reader.token}` },
      }
    );
    expect(readOnlyApprove.status).toBe(403);

    const listRes = await prodFetch(
      "https://example.com/api/v1/device-auth/requests?status=pending",
      { headers: { Authorization: `Bearer ${reader.token}` } }
    );
    expect(listRes.status).toBe(200);
    const listBody = await parseJsonResponse(listRes, DeviceEnrollmentsListResponseSchema);
    expect(listBody.enrollments).toHaveLength(1);
    const rawListItem = listBody.enrollments[0] as Record<string, unknown>;
    expect("deviceCodeHash" in rawListItem).toBe(false);
    expect("device_code_hash" in rawListItem).toBe(false);
    expect("publicKeySpki" in rawListItem).toBe(false);
    expect("public_key_spki" in rawListItem).toBe(false);

    const detailRes = await prodFetch(
      `https://example.com/api/v1/device-auth/requests/${normalizeUserCode(started.userCode).toLowerCase()}`,
      { headers: { Authorization: `Bearer ${reader.token}` } }
    );
    expect(detailRes.status).toBe(200);
    const detailBody = await parseJsonResponse(detailRes, DeviceEnrollmentDetailResponseSchema);
    expect(detailBody.enrollment.userCode).toBe(started.userCode);

    const approveRes = await prodFetch(
      `https://example.com/api/v1/device-auth/requests/${started.userCode}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${admin.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          decisionNote: "Verified laptop",
        }),
      }
    );
    expect(approveRes.status).toBe(200);
    const approved = await parseJsonResponse(approveRes, ApproveDeviceEnrollmentResponseSchema);
    expect(approved.enrollment.status).toBe("approved");
    expect(approved.enrollment.approvedProjectId).toBe(project.id);
    expect(approved.actor.hasToken).toBe(false);
    expect(approved.actor.publicKeyFingerprint).toBe(identity.publicKeyFingerprint);
    expect("token" in (approved as Record<string, unknown>)).toBe(false);

    const doubleApprove = await prodFetch(
      `https://example.com/api/v1/device-auth/requests/${started.userCode}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${admin.token}` },
      }
    );
    expect(doubleApprove.status).toBe(409);

    const tokenRes = await pollToken(identity, started.deviceCode);
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers.get("Cache-Control")).toBe("no-store");
    const tokenBody = await parseJsonResponse(tokenRes, DeviceAuthTokenSuccessResponseSchema);
    expect(tokenBody.token.startsWith("apm_")).toBe(true);
    expect(tokenBody.actorId).toBe(approved.actor.id);
    expect(tokenBody.role).toBe("builder_agent");
    expect(tokenBody.projectId).toBe(project.id);
    expect(tokenBody.projectKey).toBe("CORE");
    expect(tokenBody.publicKeyFingerprint).toBe(identity.publicKeyFingerprint);

    const meRes = await prodFetch("https://example.com/api/v1/me", {
      headers: { Authorization: `Bearer ${tokenBody.token}` },
    });
    expect(meRes.status).toBe(200);
    const meBody = await parseJsonResponse(
      meRes,
      z.object({
        actor: z.object({
          id: z.string(),
          role: z.string(),
        }),
      })
    );
    expect(meBody.actor.id).toBe(approved.actor.id);
    expect(meBody.actor.role).toBe("builder_agent");

    const replayRes = await pollToken(identity, started.deviceCode);
    expect(replayRes.status).toBe(400);
    expect((await parseJsonResponse(replayRes, ErrorResponseSchema)).error.code).toBe(
      "ALREADY_CONSUMED"
    );

    const actorsRes = await prodFetch("https://example.com/api/v1/actors", {
      headers: { Authorization: `Bearer ${reader.token}` },
    });
    expect(actorsRes.status).toBe(200);
    const actorsBody = await parseJsonResponse(
      actorsRes,
      z.object({
        actors: z.array(
          z.object({
            id: z.string(),
            publicKeyFingerprint: z.string().nullable().optional(),
          })
        ),
      })
    );
    const enrolled = actorsBody.actors.find((actor) => actor.id === approved.actor.id);
    expect(enrolled?.publicKeyFingerprint).toBe(identity.publicKeyFingerprint);
  });

  it("rejects invalid PoP signature, wrong fingerprint, and stale timestamp on start", async () => {
    const identity = await generateTestEd25519Identity();
    const otherIdentity = await generateTestEd25519Identity();
    const now = Math.floor(Date.now() / 1000);

    const badSig = await signMessage(
      otherIdentity.privateKey,
      buildDeviceStartMessage(identity.publicKeyFingerprint, now)
    );
    const badSigRes = await startEnrollment(identity, { timestamp: now, signature: badSig });
    expect(badSigRes.status).toBe(401);
    expect((await parseJsonResponse(badSigRes, ErrorResponseSchema)).error.code).toBe(
      "INVALID_PROOF"
    );

    const wrongFpRes = await startEnrollment(identity, {
      publicKeyFingerprint: otherIdentity.publicKeyFingerprint,
    });
    expect(wrongFpRes.status).toBe(401);
    expect((await parseJsonResponse(wrongFpRes, ErrorResponseSchema)).error.code).toBe(
      "INVALID_PROOF"
    );

    const staleRes = await startEnrollment(identity, {
      timestamp: now - (DEVICE_AUTH_POP_MAX_SKEW_SECONDS + 30),
    });
    expect(staleRes.status).toBe(401);
    expect((await parseJsonResponse(staleRes, ErrorResponseSchema)).error.code).toBe(
      "INVALID_PROOF"
    );
  });

  it("handles deny, expire, and custom actorId conflict rollback cleanly", async () => {
    const admin = await seedActor({
      id: "admin@example.com",
      displayName: "Admin",
      role: "human",
      scopes: ["*"],
    });
    await seedActor({
      id: "taken-worker",
      displayName: "Existing Worker",
      role: "builder_agent",
      scopes: ["tasks:read"],
    });

    const denyIdentity = await generateTestEd25519Identity();
    const denyStarted = await parseJsonResponse(
      await startEnrollment(denyIdentity, { requestedRole: "reviewer" }),
      DeviceAuthStartResponseSchema
    );
    const denyRes = await prodFetch(
      `https://example.com/api/v1/device-auth/requests/${denyStarted.userCode}/deny`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${admin.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decisionNote: "Unknown device" }),
      }
    );
    expect(denyRes.status).toBe(200);
    const denied = await parseJsonResponse(denyRes, DenyDeviceEnrollmentResponseSchema);
    expect(denied.enrollment.status).toBe("denied");

    const denyPoll = await pollToken(denyIdentity, denyStarted.deviceCode);
    expect(denyPoll.status).toBe(400);
    expect((await parseJsonResponse(denyPoll, ErrorResponseSchema)).error.code).toBe(
      "ACCESS_DENIED"
    );

    const expireIdentity = await generateTestEd25519Identity();
    const expireStarted = await parseJsonResponse(
      await startEnrollment(expireIdentity),
      DeviceAuthStartResponseSchema
    );
    await env.DB.prepare(
      `UPDATE worker_device_enrollments SET expires_at = ? WHERE user_code = ?`
    )
      .bind("2020-01-01T00:00:00.000Z", normalizeUserCode(expireStarted.userCode))
      .run();

    const expirePoll = await pollToken(expireIdentity, expireStarted.deviceCode);
    expect(expirePoll.status).toBe(400);
    expect((await parseJsonResponse(expirePoll, ErrorResponseSchema)).error.code).toBe(
      "EXPIRED_TOKEN"
    );

    const expireApprove = await prodFetch(
      `https://example.com/api/v1/device-auth/requests/${expireStarted.userCode}/approve`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${admin.token}` },
      }
    );
    expect(expireApprove.status).toBe(409);

    const conflictIdentity = await generateTestEd25519Identity();
    const conflictStarted = await parseJsonResponse(
      await startEnrollment(conflictIdentity),
      DeviceAuthStartResponseSchema
    );
    const conflictRes = await prodFetch(
      `https://example.com/api/v1/device-auth/requests/${conflictStarted.userCode}/approve`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${admin.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ actorId: "taken-worker" }),
      }
    );
    expect(conflictRes.status).toBe(409);

    const afterConflict = await parseJsonResponse(
      await prodFetch(
        `https://example.com/api/v1/device-auth/requests/${conflictStarted.userCode}`,
        { headers: { Authorization: `Bearer ${admin.token}` } }
      ),
      DeviceEnrollmentDetailResponseSchema
    );
    expect(afterConflict.enrollment.status).toBe("pending");
    expect(afterConflict.enrollment.approvedActorId).toBeNull();
  });

  it("defaults requestedRole=triage approval to triage_agent with tri- actorId prefix", async () => {
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const row: Record<string, unknown> = {
      id: "enr-triage-1",
      device_code_hash: "hash-triage-1",
      user_code: "TRCD1234",
      status: "pending",
      public_key_spki: "spki-triage",
      public_key_fingerprint: "fp-triage-1234567890",
      device_name: "Triage Daemon",
      hostname: "triage-host-01",
      requested_role: "triage",
      requested_project: null,
      lane: "backend",
      runtime: "claude",
      review_focus: null,
      is_advisory: 0,
      client_version: "1.0.0",
      interval_seconds: 5,
      expires_at: expiresAt,
      last_polled_at: null,
      approved_by: null,
      approved_at: null,
      approved_actor_id: null,
      approved_project_id: null,
      denied_by: null,
      denied_at: null,
      decision_note: null,
      consumed_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };

    const fakeDb = {
      prepare(sql: string) {
        let bound: unknown[] = [];
        return {
          bind(...args: unknown[]) {
            bound = args;
            return this;
          },
          async first() {
            if (sql.includes("FROM worker_device_enrollments")) {
              return { ...row };
            }
            return null;
          },
          async run() {
            if (sql.includes("UPDATE worker_device_enrollments") && sql.includes("status = 'approved'")) {
              row.status = "approved";
              row.approved_by = bound[0];
              row.approved_at = bound[1];
              row.approved_actor_id = bound[2];
              row.approved_project_id = bound[3];
              row.decision_note = bound[4];
              row.updated_at = bound[5];
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 1 } };
          },
        };
      },
    } as unknown as D1Database;

    const result = await approveDeviceEnrollment(
      fakeDb,
      "enr-triage-1",
      {},
      {
        id: "admin@example.com",
        displayName: "Admin",
        role: "human",
        scopes: ["*"],
        authSource: "bearer",
      }
    );

    expect(result.actor.role).toBe("triage_agent");
    expect(result.actor.id).toMatch(/^tri-triage-host-01-/);
    expect(result.enrollment.requestedRole).toBe("triage");
  });

  it("logs structured warnings for Ed25519 import/verify failures without leaking keys or signatures", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const nowSeconds = Math.floor(Date.now() / 1000);

    try {
      const invalidSpki = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const invalidSpkiB64 = encodeBase64Url(invalidSpki);
      const invalidSpkiFp = await computePublicKeyFingerprint(invalidSpki);
      const fakeSigB64 = encodeBase64Url(new Uint8Array(64).fill(9));

      await expect(
        verifyEd25519Proof({
          publicKeySpki: invalidSpkiB64,
          publicKeyFingerprint: invalidSpkiFp,
          message: "test-message",
          timestamp: nowSeconds,
          signature: fakeSigB64,
          nowSeconds,
        })
      ).rejects.toThrow("Invalid Ed25519 public key");

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const importLogRaw = String(warnSpy.mock.calls[0]?.[0]);
      expect(importLogRaw).not.toContain(invalidSpkiB64);
      expect(importLogRaw).not.toContain(fakeSigB64);
      const importLog = z
        .object({
          level: z.literal("warn"),
          event: z.literal("device_auth_import_key_failed"),
          error: z.object({ name: z.string(), message: z.string() }),
        })
        .parse(JSON.parse(importLogRaw));
      expect(importLog.event).toBe("device_auth_import_key_failed");

      warnSpy.mockClear();
      const identity = await generateTestEd25519Identity();
      const validSig = await signMessage(identity.privateKey, "test-message-2");
      const verifySpy = vi
        .spyOn(crypto.subtle, "verify")
        .mockRejectedValueOnce(new Error("subtle verify boom"));
      try {
        await expect(
          verifyEd25519Proof({
            publicKeySpki: identity.publicKeySpki,
            publicKeyFingerprint: identity.publicKeyFingerprint,
            message: "test-message-2",
            timestamp: nowSeconds,
            signature: validSig,
            nowSeconds,
          })
        ).rejects.toThrow("Ed25519 signature verification failed");
      } finally {
        verifySpy.mockRestore();
      }

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const verifyLogRaw = String(warnSpy.mock.calls[0]?.[0]);
      expect(verifyLogRaw).not.toContain(identity.publicKeySpki);
      expect(verifyLogRaw).not.toContain(validSig);
      const verifyLog = z
        .object({
          level: z.literal("warn"),
          event: z.literal("device_auth_verify_failed"),
          error: z.object({ name: z.string(), message: z.string() }),
        })
        .parse(JSON.parse(verifyLogRaw));
      expect(verifyLog.error.message).toContain("subtle verify boom");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("logs auth_invalid_request_url without leaking the raw URL on cookie-authenticated requests", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const rs256Pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"]
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", rs256Pair.publicKey)) as JsonWebKey;
    const header = encodeBase64Url(
      TEXT_ENCODER.encode(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }))
    );
    const payload = encodeBase64Url(
      TEXT_ENCODER.encode(
        JSON.stringify({
          aud: ["test-aud"],
          iss: "https://test-team.cloudflareaccess.com",
          sub: "u1",
          email: "alice@example.com",
          exp: Math.floor(Date.now() / 1000) + 300,
        })
      )
    );
    const signingInput = TEXT_ENCODER.encode(`${header}.${payload}`);
    const sigBuf = await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      rs256Pair.privateKey,
      signingInput
    );
    const jwt = `${header}.${payload}.${encodeBase64Url(new Uint8Array(sigBuf))}`;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const secretRawUrl = "not-a-valid-url-SECRET_TOKEN_MARKER";
    try {
      await seedActor({
        id: "alice@example.com",
        displayName: "Alice",
        role: "human",
        scopes: ["*"],
      });
      const fakeRequest = {
        method: "POST",
        url: secretRawUrl,
        headers: new Headers({
          Cookie: `CF_Authorization=${jwt}`,
          Origin: "https://example.com",
        }),
      } as unknown as Request;

      await expect(
        authenticateRequest(fakeRequest, {
          ...env,
          DEV_BYPASS_AUTH: "false",
          CF_ACCESS_TEAM_DOMAIN: "test-team.cloudflareaccess.com",
          CF_ACCESS_AUD: "test-aud",
        })
      ).rejects.toThrow("Cross-origin cookie-authenticated requests are not allowed");

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const loggedRaw = String(warnSpy.mock.calls[0]?.[0]);
      expect(loggedRaw).not.toContain(secretRawUrl);
      expect(loggedRaw).not.toContain(jwt);
      const logged = z
        .object({
          level: z.literal("warn"),
          event: z.literal("auth_invalid_request_url"),
          error: z.object({ name: z.string(), message: z.string() }),
        })
        .parse(JSON.parse(loggedRaw));
      expect(logged.event).toBe("auth_invalid_request_url");
    } finally {
      globalThis.fetch = origFetch;
      warnSpy.mockRestore();
    }
  });
});
