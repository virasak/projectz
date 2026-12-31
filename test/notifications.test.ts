import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  MAX_PUSH_PAYLOAD_BYTES,
  NotifiableDomainEventSchema,
  NotificationConfigResponseSchema,
  PushNotificationPayloadSchema,
  PushSubscriptionListResponseSchema,
  PushSubscriptionViewSchema,
  TestPushNotificationResponseSchema,
  buildBoundedPushPayload,
  classifyBoardEventForNotification,
  isSafeRelativeNotificationUrl,
  sanitizeNotificationUrl,
  truncateText,
  validatePushEndpointUrl,
} from "../src/domain/notifications";
import { BOARD_EVENT_KINDS } from "../src/domain/schemas";
import type { BoardEvent } from "../src/domain/types";
import {
  dispatchPushForProjectEvent,
  sendTestPushNotification,
  upsertPushSubscription,
} from "../src/services/push-subscriptions";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  createVapidAuthHeader,
  encryptWebPushPayload,
  sendWebPushNotification,
} from "../src/services/web-push";
import { applyTestMigrations, parseJsonResponse, seedActor, seedProject } from "./helpers";

const NOW_ISO = "2026-12-29T12:00:00.000Z";
const TEST_ENDPOINT = "https://fcm.googleapis.com/fcm/send/secret-device-token-xyz";
const TEST_PROJECT_ID = "proj_test_1";
const TEST_WORK_ITEM_ID = "wi_test_1";

function isCryptoKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
  return "publicKey" in value && "privateKey" in value;
}

async function generateVapidKeyPair() {
  const generated = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  if (!isCryptoKeyPair(generated)) {
    throw new Error("Expected ECDSA key pair");
  }
  const exportedPub = await crypto.subtle.exportKey("raw", generated.publicKey);
  if (!(exportedPub instanceof ArrayBuffer)) {
    throw new Error("Expected ArrayBuffer public key");
  }
  const rawPub = new Uint8Array(exportedPub);
  const exportedJwk = await crypto.subtle.exportKey("jwk", generated.privateKey);
  if (exportedJwk instanceof ArrayBuffer || !exportedJwk.d) {
    throw new Error("Missing private scalar d in generated JWK");
  }
  const exportedPkcs8 = await crypto.subtle.exportKey("pkcs8", generated.privateKey);
  if (!(exportedPkcs8 instanceof ArrayBuffer)) {
    throw new Error("Expected ArrayBuffer pkcs8 key");
  }
  return {
    publicKey: bytesToBase64Url(rawPub),
    privateKeyRaw: exportedJwk.d,
    privateKeyJwk: JSON.stringify(exportedJwk),
    privateKeyPkcs8: bytesToBase64Url(new Uint8Array(exportedPkcs8)),
    cryptoPublicKey: generated.publicKey,
  };
}

async function generateClientSubscriptionKeys() {
  const generated = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  if (!isCryptoKeyPair(generated)) {
    throw new Error("Expected ECDH key pair");
  }
  const exportedPub = await crypto.subtle.exportKey("raw", generated.publicKey);
  if (!(exportedPub instanceof ArrayBuffer)) {
    throw new Error("Expected ArrayBuffer public key");
  }
  const rawPub = new Uint8Array(exportedPub);
  const authBytes = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(authBytes);
  return {
    p256dh: bytesToBase64Url(rawPub),
    auth: bytesToBase64Url(authBytes),
    rawPub,
    authBytes,
    privateKey: generated.privateKey,
  };
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function decryptWebPushAes128Gcm(
  encrypted: Uint8Array<ArrayBuffer>,
  clientPrivateKey: CryptoKey,
  clientPublicBytes: Uint8Array<ArrayBuffer>,
  authBytes: Uint8Array<ArrayBuffer>
): Promise<string> {
  const salt = encrypted.slice(0, 16);
  const recordSize = new DataView(encrypted.buffer, encrypted.byteOffset + 16, 4).getUint32(
    0,
    false
  );
  expect(recordSize).toBe(4096);
  const idLen = encrypted[20] ?? 0;
  expect(idLen).toBe(65);
  const asPublicBytes = encrypted.slice(21, 21 + idLen);
  const ciphertext = encrypted.slice(21 + idLen);

  const asPublicKey = await crypto.subtle.importKey(
    "raw",
    asPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const ecdhAlgo = { name: "ECDH", public: asPublicKey } as SubtleCryptoDeriveKeyAlgorithm;
  const sharedSecret = await crypto.subtle.deriveBits(ecdhAlgo, clientPrivateKey, 256);

  const enc = new TextEncoder();
  const keyInfo = concatBytes(enc.encode("WebPush: info\0"), clientPublicBytes, asPublicBytes);
  const sharedKey = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, [
    "deriveBits",
  ]);
  const ikm = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: authBytes, info: keyInfo },
    sharedKey,
    256
  );
  const ikmKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const cekBits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: enc.encode("Content-Encoding: aes128gcm\0"),
    },
    ikmKey,
    128
  );
  const nonceBits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: enc.encode("Content-Encoding: nonce\0"),
    },
    ikmKey,
    96
  );
  const cek = await crypto.subtle.importKey("raw", cekBits, { name: "AES-GCM" }, false, [
    "decrypt",
  ]);
  const decrypted = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonceBits }, cek, ciphertext)
  );
  expect(decrypted[decrypted.length - 1]).toBe(0x02);
  return new TextDecoder().decode(decrypted.slice(0, decrypted.length - 1));
}

/**
 * Records every promise the DO hands to `ctx.waitUntil` and returns a function
 * that waits for all of them, so assertions see the complete set of deliveries.
 */
async function trackBackgroundWork(stub: DurableObjectStub): Promise<() => Promise<void>> {
  const pending: Promise<unknown>[] = [];
  await runInDurableObject(stub, (_instance, state) => {
    const waitUntil = state.waitUntil.bind(state);
    vi.spyOn(state, "waitUntil").mockImplementation((promise) => {
      pending.push(promise);
      waitUntil(promise);
    });
  });
  return async () => {
    await runInDurableObject(stub, async () => {
      await Promise.all(pending.splice(0));
    });
  };
}

describe("notifications domain", () => {
  it("preserves BOARD_EVENT_KINDS length at 32", () => {
    expect(BOARD_EVENT_KINDS).toHaveLength(32);
  });

  it("classifies attention, state_change, worker, and suppressed events accurately", () => {
    const ctx = { projectKey: "PROJ", itemKey: "PROJ-42" };

    const approvalReq = classifyBoardEventForNotification(
      {
        kind: "approval_requested",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        gateId: "g1",
        gateType: "trust_boundary",
        timestamp: NOW_ISO,
      },
      ctx
    );
    expect(approvalReq).toMatchObject({
      category: "attention",
      urgency: "high",
      tag: "projz:PROJ-42:approval",
      url: "/tickets/PROJ-42",
      requireInteraction: true,
    });

    const reviewApproval = classifyBoardEventForNotification(
      {
        kind: "review_submitted",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        status: "awaiting_human_approval",
        timestamp: NOW_ISO,
      },
      ctx
    );
    expect(reviewApproval?.category).toBe("attention");
    expect(reviewApproval?.requireInteraction).toBe(true);
    expect(
      classifyBoardEventForNotification(
        {
          kind: "review_submitted",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          status: "in_review",
          timestamp: NOW_ISO,
        },
        ctx
      )
    ).toBeNull();

    const quarantinedTransition = classifyBoardEventForNotification(
      {
        kind: "work_item_transitioned",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        fromStatus: "in_progress",
        toStatus: "quarantined",
        reason: "max cost reached",
        timestamp: NOW_ISO,
      },
      ctx
    );
    expect(quarantinedTransition).toMatchObject({
      category: "attention",
      urgency: "high",
      tag: "projz:PROJ-42:attention",
      requireInteraction: true,
    });

    for (const status of [
      "ready",
      "in_review",
      "changes_requested",
      "done",
      "blocked",
      "awaiting_external",
      "canceled",
    ] as const) {
      const desc = classifyBoardEventForNotification(
        {
          kind: "work_item_transitioned",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          fromStatus: "in_progress",
          toStatus: status,
          timestamp: NOW_ISO,
        },
        ctx
      );
      expect(desc).toMatchObject({
        category: "state_change",
        urgency: "normal",
        tag: "projz:PROJ-42:state",
        requireInteraction: false,
      });
    }

    expect(
      classifyBoardEventForNotification(
        {
          kind: "work_item_transitioned",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          fromStatus: "backlog",
          toStatus: "specifying",
          timestamp: NOW_ISO,
        },
        ctx
      )
    ).toBeNull();

    expect(
      classifyBoardEventForNotification(
        {
          kind: "lease_expired",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          fencingToken: 1,
          toStatus: "quarantined",
          attemptsUsed: 3,
          timestamp: NOW_ISO,
        },
        ctx
      )
    ).toMatchObject({ category: "attention", urgency: "high", requireInteraction: true });
    expect(
      classifyBoardEventForNotification(
        {
          kind: "lease_expired",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          fencingToken: 1,
          toStatus: "ready",
          attemptsUsed: 1,
          timestamp: NOW_ISO,
        },
        ctx
      )
    ).toBeNull();

    expect(
      classifyBoardEventForNotification(
        {
          kind: "review_verdict_recorded",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          itemKey: "PROJ-42",
          verdictId: "v1",
          actorId: "rev",
          focus: "security",
          isAdvisory: false,
          verdict: "block",
          reviewedSha: "abcdef1234",
          status: "changes_requested",
          timestamp: NOW_ISO,
        },
        ctx
      )
    ).toMatchObject({ category: "attention", urgency: "high", requireInteraction: true });

    expect(
      classifyBoardEventForNotification(
        {
          kind: "review_verdict_recorded",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          itemKey: "PROJ-42",
          verdictId: "v2",
          actorId: "rev",
          focus: "security",
          isAdvisory: true,
          verdict: "block",
          reviewedSha: "abcdef1234",
          status: "in_review",
          timestamp: NOW_ISO,
        },
        ctx
      )
    ).toMatchObject({ category: "state_change", urgency: "normal", requireInteraction: false });

    const updateEvent: BoardEvent = {
      kind: "work_item_updated",
      projectId: TEST_PROJECT_ID,
      workItemId: TEST_WORK_ITEM_ID,
      itemKey: "PROJ-42",
      status: "done",
      timestamp: NOW_ISO,
    };
    expect(classifyBoardEventForNotification(updateEvent, ctx)).toBeNull();
    expect(
      classifyBoardEventForNotification(updateEvent, { ...ctx, fromStatus: "done" })
    ).toBeNull();
    expect(
      classifyBoardEventForNotification(updateEvent, { ...ctx, fromStatus: "in_progress" })
    ).toMatchObject({ category: "state_change", tag: "projz:PROJ-42:state" });
    expect(
      classifyBoardEventForNotification(
        { ...updateEvent, status: "quarantined" },
        { ...ctx, fromStatus: "in_progress" }
      )
    ).toMatchObject({ category: "attention", urgency: "high", requireInteraction: true });
    expect(
      classifyBoardEventForNotification(
        { ...updateEvent, status: "awaiting_spec_approval" },
        { ...ctx, fromStatus: "specifying" }
      )
    ).toMatchObject({
      category: "attention",
      title: "PROJ-42 Awaiting Spec Approval",
      body: "Spec and acceptance criteria are waiting for human approval.",
    });

    expect(
      classifyBoardEventForNotification(
        {
          kind: "approval_decided",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          gateId: "g1",
          decision: "approved",
          status: "in_review",
          timestamp: NOW_ISO,
        },
        ctx
      )
    ).toMatchObject({ category: "state_change", tag: "projz:PROJ-42:approval" });

    expect(
      classifyBoardEventForNotification(
        {
          kind: "items_unlocked",
          projectId: TEST_PROJECT_ID,
          triggerWorkItemId: TEST_WORK_ITEM_ID,
          unlockedWorkItemIds: ["wi_2", "wi_3"],
          timestamp: NOW_ISO,
        },
        { projectKey: "PROJ" }
      )
    ).toMatchObject({
      category: "state_change",
      tag: "projz:PROJ:unlocked",
      url: "/?project=PROJ&tab=board",
    });

    expect(
      classifyBoardEventForNotification(
        {
          kind: "quarantine_reset",
          projectId: TEST_PROJECT_ID,
          workItemId: TEST_WORK_ITEM_ID,
          actorId: "human-1",
          timestamp: NOW_ISO,
        },
        ctx
      )
    ).toMatchObject({ category: "state_change", tag: "projz:PROJ-42:attention" });

    for (const action of ["merged", "closed", "checks_failed"]) {
      expect(
        classifyBoardEventForNotification(
          {
            kind: "pr_event",
            projectId: TEST_PROJECT_ID,
            workItemId: TEST_WORK_ITEM_ID,
            itemKey: "PROJ-42",
            prNumber: 77,
            action,
            timestamp: NOW_ISO,
          },
          ctx
        )
      ).toMatchObject({ category: "state_change", tag: "projz:PROJ:pr-77" });
    }
    expect(
      classifyBoardEventForNotification(
        {
          kind: "pr_event",
          projectId: TEST_PROJECT_ID,
          prNumber: 77,
          action: "opened",
          timestamp: NOW_ISO,
        },
        { projectKey: "PROJ" }
      )
    ).toBeNull();

    expect(
      classifyBoardEventForNotification(
        {
          kind: "worker_dispatch_updated",
          projectId: TEST_PROJECT_ID,
          paused: true,
          actorId: "human-1",
          timestamp: NOW_ISO,
        },
        { projectKey: "PROJ" }
      )
    ).toMatchObject({
      category: "worker",
      urgency: "low",
      tag: "projz:PROJ:dispatch",
      url: "/?project=PROJ&tab=telemetry",
    });

    const stopRequestedEvent: BoardEvent = {
      kind: "worker_job_stop_requested",
      projectId: TEST_PROJECT_ID,
      clientId: "worker-1",
      clientName: "builder-1",
      runId: "run-99",
      workItemId: TEST_WORK_ITEM_ID,
      itemKey: "PROJ-42",
      actorId: "human-1",
      reason: "stuck",
      timestamp: NOW_ISO,
    };
    expect(NotifiableDomainEventSchema.safeParse(stopRequestedEvent).success).toBe(true);
    expect(
      classifyBoardEventForNotification(stopRequestedEvent, { projectKey: "PROJ" })
    ).toMatchObject({
      category: "worker",
      urgency: "normal",
      title: "PROJ-42 stop requested",
      tag: "projz:PROJ:worker-stop-run-99",
      url: "/?project=PROJ&tab=telemetry",
      requireInteraction: false,
    });

    const stopCompletedEvent: BoardEvent = {
      kind: "worker_job_stopped",
      projectId: TEST_PROJECT_ID,
      clientId: "worker-1",
      clientName: "builder-1",
      runId: "run-99",
      workItemId: TEST_WORK_ITEM_ID,
      itemKey: "PROJ-42",
      actorId: "actor-1",
      reason: null,
      timestamp: NOW_ISO,
    };
    expect(NotifiableDomainEventSchema.safeParse(stopCompletedEvent).success).toBe(true);
    expect(
      classifyBoardEventForNotification(stopCompletedEvent, { projectKey: "PROJ" })
    ).toMatchObject({
      category: "worker",
      urgency: "low",
      title: "PROJ-42 worker stopped",
      tag: "projz:PROJ:worker-stop-run-99",
      url: "/?project=PROJ&tab=telemetry",
      requireInteraction: false,
    });

    expect(
      NotifiableDomainEventSchema.safeParse({
        kind: "work_item_transitioned",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        fromStatus: "in_progress",
        toStatus: "backlog",
        cause: "force_stop",
        timestamp: NOW_ISO,
      }).success
    ).toBe(true);

    expect(
      classifyBoardEventForNotification(
        {
          kind: "worker_disconnected",
          projectId: TEST_PROJECT_ID,
          clientId: "worker-1",
          clientName: "builder-1",
          actorId: "actor-1",
          timestamp: NOW_ISO,
        },
        { projectKey: "PROJ" }
      )
    ).toMatchObject({ category: "worker", urgency: "low", tag: "projz:PROJ:worker-worker-1" });

    expect(
      classifyBoardEventForNotification(
        {
          kind: "worker_connected",
          projectId: TEST_PROJECT_ID,
          clientId: "worker-2",
          clientName: "builder-2",
          actorId: "actor-2",
          hostname: "macbook",
          runtime: "codex",
          maxConcurrency: 1,
          timestamp: NOW_ISO,
        },
        { projectKey: "PROJ" }
      )
    ).toMatchObject({ category: "worker", urgency: "low", tag: "projz:PROJ:worker-worker-2" });

    expect(
      classifyBoardEventForNotification(
        {
          kind: "worker_event",
          projectId: TEST_PROJECT_ID,
          clientId: "worker-2",
          clientName: "builder-2",
          actorId: "actor-2",
          level: "error",
          event: "run_failed",
          message: "crash",
          timestamp: NOW_ISO,
        },
        { projectKey: "PROJ" }
      )
    ).toMatchObject({ category: "worker", urgency: "normal", tag: "projz:PROJ:worker-err" });

    expect(
      classifyBoardEventForNotification(
        {
          kind: "worker_event",
          projectId: TEST_PROJECT_ID,
          clientId: "worker-2",
          clientName: "builder-2",
          actorId: "actor-2",
          level: "info",
          event: "run_started",
          message: "ok",
          timestamp: NOW_ISO,
        },
        { projectKey: "PROJ" }
      )
    ).toBeNull();

    const noisyEvents: BoardEvent[] = [
      {
        kind: "lease_claimed",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        actorId: "a",
        fencingToken: 1,
        expiresAt: NOW_ISO,
        timestamp: NOW_ISO,
      },
      {
        kind: "lease_renewed",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        actorId: "a",
        fencingToken: 1,
        expiresAt: NOW_ISO,
        timestamp: NOW_ISO,
      },
      {
        kind: "checkpoint_saved",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        checkpointId: "c1",
        actorId: "a",
        fencingToken: 1,
        turnsUsed: 1,
        costUsdUsed: 0.1,
        status: "in_progress",
        timestamp: NOW_ISO,
      },
      {
        kind: "usage_recorded",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        usageEventId: "u1",
        runId: "r1",
        actorId: "a",
        actorRole: "builder_agent",
        runtime: "codex",
        turnsUsed: 1,
        costUsdUsed: 0.1,
        costSource: "reported",
        status: "in_progress",
        timestamp: NOW_ISO,
      },
      {
        kind: "media_uploaded",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        itemKey: "PROJ-42",
        mediaId: "m1",
        label: "shot",
        r2Key: "media/m1.png",
        timestamp: NOW_ISO,
      },
      {
        kind: "worker_status_updated",
        projectId: TEST_PROJECT_ID,
        clientId: "w1",
        clientName: "b1",
        status: "busy",
        activeJobCount: 1,
        activeItemKeys: ["PROJ-42"],
        timestamp: NOW_ISO,
      },
      {
        kind: "dependency_updated",
        projectId: TEST_PROJECT_ID,
        blockerId: "w1",
        blockedId: "w2",
        action: "added",
        timestamp: NOW_ISO,
      },
      {
        kind: "work_item_created",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        itemKey: "PROJ-42",
        status: "ready",
        timestamp: NOW_ISO,
      },
      {
        kind: "role_message_created",
        projectId: TEST_PROJECT_ID,
        messageId: "msg1",
        fromRole: "builder",
        toRole: "reviewer",
        subject: "hi",
        timestamp: NOW_ISO,
      },
      {
        kind: "review_finding_recorded",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        findingId: "f1",
        verdict: "comment",
        status: "in_review",
        timestamp: NOW_ISO,
      },
      {
        kind: "external_wait_paused",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        itemKey: "PROJ-42",
        actorId: "a",
        externalRef: "ci",
        checkCommand: "echo ok",
        timestamp: NOW_ISO,
      },
      {
        kind: "external_wait_resumed",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        itemKey: "PROJ-42",
        actorId: "a",
        externalRef: "ci",
        outcome: "ok",
        timestamp: NOW_ISO,
      },
      {
        kind: "review_lease_claimed",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        leaseId: "rl1",
        focus: "code",
        reviewedSha: "abcdef1",
        actorId: "r",
        expiresAt: NOW_ISO,
        timestamp: NOW_ISO,
      },
      {
        kind: "review_lease_renewed",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        leaseId: "rl1",
        focus: "code",
        reviewedSha: "abcdef1",
        actorId: "r",
        expiresAt: NOW_ISO,
        timestamp: NOW_ISO,
      },
      {
        kind: "review_lease_released",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        leaseId: "rl1",
        focus: "code",
        reviewedSha: "abcdef1",
        actorId: "r",
        timestamp: NOW_ISO,
      },
      {
        kind: "review_lease_expired",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        leaseId: "rl1",
        focus: "code",
        reviewedSha: "abcdef1",
        actorId: "r",
        timestamp: NOW_ISO,
      },
    ];

    for (const event of noisyEvents) {
      expect(classifyBoardEventForNotification(event, ctx)).toBeNull();
    }
  });

  it("classifies work_item_created attention only for awaiting_spec_approval", () => {
    const awaitingSpecEvent: BoardEvent = {
      kind: "work_item_created",
      projectId: TEST_PROJECT_ID,
      workItemId: TEST_WORK_ITEM_ID,
      itemKey: "PROJ-42",
      status: "awaiting_spec_approval",
      timestamp: NOW_ISO,
    };
    expect(NotifiableDomainEventSchema.safeParse(awaitingSpecEvent).success).toBe(true);
    expect(
      classifyBoardEventForNotification(awaitingSpecEvent, {
        projectKey: "PROJ",
        itemKey: "PROJ-42",
      })
    ).toEqual({
      category: "attention",
      urgency: "high",
      title: "PROJ-42 Awaiting Spec Approval",
      body: "Spec and acceptance criteria are waiting for human approval.",
      tag: "projz:PROJ-42:attention",
      url: "/tickets/PROJ-42",
      requireInteraction: true,
    });

    for (const status of ["backlog", "specifying", "ready"] as const) {
      const createdEvent: BoardEvent = {
        kind: "work_item_created",
        projectId: TEST_PROJECT_ID,
        workItemId: TEST_WORK_ITEM_ID,
        itemKey: "PROJ-42",
        status,
        timestamp: NOW_ISO,
      };
      expect(NotifiableDomainEventSchema.safeParse(createdEvent).success).toBe(true);
      expect(
        classifyBoardEventForNotification(createdEvent, {
          projectKey: "PROJ",
          itemKey: "PROJ-42",
        })
      ).toBeNull();
    }
  });

  it("validates relative URLs and bounds UTF-8 payload byte size <= 2048", () => {
    expect(isSafeRelativeNotificationUrl("/tickets/PROJ-1")).toBe(true);
    expect(isSafeRelativeNotificationUrl("/?project=PROJ&tab=inbox")).toBe(true);
    expect(isSafeRelativeNotificationUrl("//evil.com/path")).toBe(false);
    expect(isSafeRelativeNotificationUrl("/\\evil.com")).toBe(false);
    expect(isSafeRelativeNotificationUrl("https://evil.com")).toBe(false);
    expect(isSafeRelativeNotificationUrl("/tickets/a\nb")).toBe(false);
    expect(sanitizeNotificationUrl("//evil.com", "/tickets/PROJ-1")).toBe("/tickets/PROJ-1");
    expect(sanitizeNotificationUrl("javascript:alert(1)", "//evil.com")).toBe("/");
    expect(truncateText("hello world", 8)).toBe("hello w…");

    const bounded = buildBoundedPushPayload({
      eventId: "e".repeat(180),
      projectId: "p".repeat(100),
      projectKey: "PROJ",
      workItemId: "w".repeat(100),
      itemKey: "PROJ-1",
      category: "attention",
      urgency: "high",
      title: "🚨".repeat(120),
      body: "สวัสดี🚀".repeat(80),
      tag: "projz:PROJ-1:attention",
      url: "//evil.com/phish",
      requireInteraction: true,
      timestamp: NOW_ISO,
    });
    expect(bounded.url).toBe("/");
    expect(new TextEncoder().encode(JSON.stringify(bounded)).byteLength).toBeLessThanOrEqual(
      MAX_PUSH_PAYLOAD_BYTES
    );
    expect(PushNotificationPayloadSchema.safeParse(bounded).success).toBe(true);
  });

  it("enforces SSRF allowlist and dev localhost rules on push endpoints", () => {
    expect(validatePushEndpointUrl(TEST_ENDPOINT, {}).ok).toBe(true);
    expect(validatePushEndpointUrl("https://sub.notify.windows.com/abc", {}).ok).toBe(true);
    expect(validatePushEndpointUrl("https://updates.push.services.mozilla.com/wpush/v2/x", {}).ok).toBe(
      true
    );

    expect(validatePushEndpointUrl("http://fcm.googleapis.com/send/abc", {}).ok).toBe(false);
    expect(validatePushEndpointUrl("https://user:pass@fcm.googleapis.com/send/abc", {}).ok).toBe(
      false
    );
    expect(validatePushEndpointUrl("https://169.254.169.254/latest/meta-data", {}).ok).toBe(false);
    expect(validatePushEndpointUrl("https://attacker.example/hook", {}).ok).toBe(false);
    expect(validatePushEndpointUrl("https://fcm.googleapis.com/a\rb", {}).ok).toBe(false);
    expect(
      validatePushEndpointUrl(`https://fcm.googleapis.com/${"a".repeat(2050)}`, {}).ok
    ).toBe(false);

    expect(validatePushEndpointUrl("http://localhost:8787/push", {}).ok).toBe(false);
    expect(
      validatePushEndpointUrl("http://localhost:8787/push", { DEV_BYPASS_AUTH: "true" }).ok
    ).toBe(true);
    expect(
      validatePushEndpointUrl("http://127.0.0.1:9999/push", { DEV_BYPASS_AUTH: "true" }).ok
    ).toBe(true);
    expect(
      validatePushEndpointUrl("http://10.0.0.1/push", { DEV_BYPASS_AUTH: "true" }).ok
    ).toBe(false);

    expect(
      validatePushEndpointUrl("https://relay.custom-push.test/send/1", {
        PUSH_ALLOWED_HOSTS: " *, .custom-push.test , ",
      }).ok
    ).toBe(true);
    expect(
      validatePushEndpointUrl("https://evil.example/send/1", {
        PUSH_ALLOWED_HOSTS: "*",
      }).ok
    ).toBe(false);
  });
});

describe("web push crypto & delivery", () => {
  it("creates verifiable ES256 VAPID auth headers for raw, JWK, and PKCS8 private keys", async () => {
    const vapid = await generateVapidKeyPair();
    for (const privateKey of [vapid.privateKeyRaw, vapid.privateKeyJwk, vapid.privateKeyPkcs8]) {
      const header = await createVapidAuthHeader(
        "https://fcm.googleapis.com",
        { publicKey: vapid.publicKey, privateKey, subject: "mailto:ops@example.com" },
        1_700_000_000
      );
      expect(header).toMatch(/^vapid t=[^,]+, k=/);
      const token = header.slice("vapid t=".length, header.indexOf(", k="));
      const parts = token.split(".");
      expect(parts).toHaveLength(3);
      const [hB64, pB64, sB64] = parts;
      if (!hB64 || !pB64 || !sB64) throw new Error("Invalid JWT parts");

      const jwtHeader: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(hB64)));
      expect(jwtHeader).toEqual({ typ: "JWT", alg: "ES256" });
      const jwtClaims: unknown = JSON.parse(new TextDecoder().decode(base64UrlToBytes(pB64)));
      expect(jwtClaims).toEqual({
        aud: "https://fcm.googleapis.com",
        exp: 1_700_043_200,
        sub: "mailto:ops@example.com",
      });

      const verified = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        vapid.cryptoPublicKey,
        base64UrlToBytes(sB64),
        new TextEncoder().encode(`${hB64}.${pB64}`)
      );
      expect(verified).toBe(true);
    }
  });

  it("encrypts payloads using RFC 8291 aes128gcm that decrypt cleanly with client ECDH keys", async () => {
    const client = await generateClientSubscriptionKeys();
    const plaintext = JSON.stringify({
      title: "PROJ-42 needs approval",
      body: "Trust boundary gate pending — 🚀",
    });

    const encrypted = await encryptWebPushPayload(plaintext, client.p256dh, client.auth);
    const decrypted = await decryptWebPushAes128Gcm(
      encrypted,
      client.privateKey,
      client.rawPub,
      client.authBytes
    );
    expect(decrypted).toBe(plaintext);
  });

  it("handles 201, 404/410, 302 manual redirect, 500, and sanitized network throws", async () => {
    const vapid = await generateVapidKeyPair();
    const client = await generateClientSubscriptionKeys();
    const pushEnv = {
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKeyRaw,
      VAPID_SUBJECT: "mailto:ops@example.com",
    };
    const payload = buildBoundedPushPayload({
      eventId: "proj:1",
      projectId: TEST_PROJECT_ID,
      projectKey: "PROJ",
      workItemId: TEST_WORK_ITEM_ID,
      itemKey: "PROJ-1",
      category: "attention",
      urgency: "high",
      title: "Alert",
      body: "Needs attention",
      tag: "projz:PROJ-1:attention",
      url: "/tickets/PROJ-1",
      requireInteraction: true,
      timestamp: NOW_ISO,
    });
    const sub = {
      id: "sub_1",
      endpoint: TEST_ENDPOINT,
      endpointHost: "fcm.googleapis.com",
      p256dh: client.p256dh,
      auth: client.auth,
    };

    const okRes = await sendWebPushNotification(
      sub,
      payload,
      pushEnv,
      async (_url, init) => {
        expect(init?.redirect).toBe("manual");
        expect(init?.method).toBe("POST");
        return new Response(null, { status: 201 });
      }
    );
    expect(okRes).toEqual({ ok: true, status: 201, expired: false, error: null });

    const goneRes = await sendWebPushNotification(
      sub,
      payload,
      pushEnv,
      async () => new Response(null, { status: 410 })
    );
    expect(goneRes).toEqual({ ok: false, status: 410, expired: true, error: "HTTP 410" });

    const notFoundRes = await sendWebPushNotification(
      sub,
      payload,
      pushEnv,
      async () => new Response(null, { status: 404 })
    );
    expect(notFoundRes).toEqual({ ok: false, status: 404, expired: true, error: "HTTP 404" });

    const redirectRes = await sendWebPushNotification(
      sub,
      payload,
      pushEnv,
      async () => new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/" } })
    );
    expect(redirectRes).toEqual({ ok: false, status: 302, expired: false, error: "HTTP 302" });

    const serverErrRes = await sendWebPushNotification(
      sub,
      payload,
      pushEnv,
      async () => new Response(null, { status: 500 })
    );
    expect(serverErrRes).toEqual({ ok: false, status: 500, expired: false, error: "HTTP 500" });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const thrownRes = await sendWebPushNotification(sub, payload, pushEnv, async () => {
        throw new Error(`fetch failed for ${sub.endpoint} key=${sub.p256dh} auth=${sub.auth}`);
      });
      expect(thrownRes.ok).toBe(false);
      expect(thrownRes.expired).toBe(false);
      expect(thrownRes.error).not.toContain("secret-device-token-xyz");
      expect(thrownRes.error).not.toContain(sub.p256dh);
      expect(thrownRes.error).not.toContain(sub.auth);
      const logged = warnSpy.mock.calls.map((args) => String(args[0])).join("\n");
      expect(logged).not.toContain("secret-device-token-xyz");
      expect(logged).not.toContain(sub.p256dh);
      expect(logged).not.toContain(sub.auth);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("notifications REST API, service dispatch, and DO funnel", () => {
  const originalVapidPub = env.VAPID_PUBLIC_KEY;
  const originalVapidPriv = env.VAPID_PRIVATE_KEY;
  const originalVapidSub = env.VAPID_SUBJECT;

  beforeEach(async () => {
    await applyTestMigrations();
    await env.DB.prepare("DELETE FROM push_subscriptions").run();
    env.VAPID_PUBLIC_KEY = undefined;
    env.VAPID_PRIVATE_KEY = undefined;
    env.VAPID_SUBJECT = undefined;
  });

  afterEach(() => {
    env.VAPID_PUBLIC_KEY = originalVapidPub;
    env.VAPID_PRIVATE_KEY = originalVapidPriv;
    env.VAPID_SUBJECT = originalVapidSub;
    vi.restoreAllMocks();
  });

  it("enforces auth scopes, config state, CRUD, masking, SSRF validation, and owner isolation", async () => {
    const project = await seedProject({ key: "NTF" });
    const actorA = await seedActor({
      displayName: "Operator A",
      role: "human",
      scopes: ["tasks:read", "tasks:write"],
    });
    const actorB = await seedActor({
      displayName: "Operator B",
      role: "human",
      scopes: ["tasks:read"],
    });
    const noScope = await seedActor({
      displayName: "No Scope",
      role: "builder_agent",
      scopes: ["artifacts:read"],
    });

    const deniedRes = await SELF.fetch("https://example.com/api/v1/notifications/config", {
      headers: { Authorization: `Bearer ${noScope.token}` },
    });
    expect(deniedRes.status).toBe(403);

    const unconfiguredRes = await SELF.fetch("https://example.com/api/v1/notifications/config", {
      headers: { Authorization: `Bearer ${actorA.token}` },
    });
    expect(unconfiguredRes.status).toBe(200);
    expect(await parseJsonResponse(unconfiguredRes, NotificationConfigResponseSchema)).toEqual({
      webPushConfigured: false,
      vapidPublicKey: null,
      defaultCategories: DEFAULT_NOTIFICATION_PREFERENCES,
    });

    const unconfiguredTest = await SELF.fetch("https://example.com/api/v1/notifications/test", {
      method: "POST",
      headers: { Authorization: `Bearer ${actorA.token}` },
    });
    expect(unconfiguredTest.status).toBe(400);

    const vapid = await generateVapidKeyPair();
    env.VAPID_PUBLIC_KEY = vapid.publicKey;
    env.VAPID_PRIVATE_KEY = vapid.privateKeyRaw;

    const configuredRes = await SELF.fetch("https://example.com/api/v1/notifications/config", {
      headers: { Authorization: `Bearer ${actorA.token}` },
    });
    expect(configuredRes.status).toBe(200);
    expect(await parseJsonResponse(configuredRes, NotificationConfigResponseSchema)).toEqual({
      webPushConfigured: true,
      vapidPublicKey: vapid.publicKey,
      defaultCategories: DEFAULT_NOTIFICATION_PREFERENCES,
    });

    const client = await generateClientSubscriptionKeys();
    const ssrfRes = await SELF.fetch("https://example.com/api/v1/notifications/subscriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${actorA.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        endpoint: "https://internal.evil.local/push",
        keys: { p256dh: client.p256dh, auth: client.auth },
      }),
    });
    expect(ssrfRes.status).toBe(400);

    const createRes = await SELF.fetch("https://example.com/api/v1/notifications/subscriptions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${actorA.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        endpoint: TEST_ENDPOINT,
        keys: { p256dh: client.p256dh, auth: client.auth },
        projectId: project.id,
        deviceLabel: "Desk Chrome",
        categories: { worker: true },
      }),
    });
    expect(createRes.status).toBe(201);
    const createdText = await createRes.text();
    expect(createdText).not.toContain(TEST_ENDPOINT);
    expect(createdText).not.toContain(client.p256dh);
    expect(createdText).not.toContain(client.auth);
    const created = z
      .object({ subscription: PushSubscriptionViewSchema })
      .parse(JSON.parse(createdText));
    expect(created.subscription.endpointHost).toBe("fcm.googleapis.com");
    expect(created.subscription.categories).toEqual({
      attention: true,
      state_change: true,
      worker: true,
    });

    const listA = await SELF.fetch("https://example.com/api/v1/notifications/subscriptions", {
      headers: { Authorization: `Bearer ${actorA.token}` },
    });
    const listAText = await listA.text();
    expect(listAText).not.toContain("secret-device-token-xyz");
    expect(listAText).not.toContain(client.p256dh);
    expect(listAText).not.toContain(client.auth);
    const parsedListA = PushSubscriptionListResponseSchema.parse(JSON.parse(listAText));
    expect(parsedListA.subscriptions).toHaveLength(1);

    const otherPatch = await SELF.fetch(
      `https://example.com/api/v1/notifications/subscriptions/${created.subscription.id}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${actorB.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ enabled: false }),
      }
    );
    expect(otherPatch.status).toBe(404);

    const otherDelete = await SELF.fetch(
      `https://example.com/api/v1/notifications/subscriptions/${created.subscription.id}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${actorB.token}` },
      }
    );
    expect(otherDelete.status).toBe(404);

    const otherTest = await SELF.fetch("https://example.com/api/v1/notifications/test", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${actorB.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ subscriptionId: created.subscription.id }),
    });
    expect(otherTest.status).toBe(404);

    const patchRes = await SELF.fetch(
      `https://example.com/api/v1/notifications/subscriptions/${created.subscription.id}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${actorA.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ deviceLabel: "Laptop", categories: { worker: false } }),
      }
    );
    expect(patchRes.status).toBe(200);
    const patched = await parseJsonResponse(
      patchRes,
      z.object({ subscription: PushSubscriptionViewSchema })
    );
    expect(patched.subscription.deviceLabel).toBe("Laptop");
    expect(patched.subscription.categories.worker).toBe(false);

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 201 }));
    const testRes = await SELF.fetch("https://example.com/api/v1/notifications/test", {
      method: "POST",
      headers: { Authorization: `Bearer ${actorA.token}` },
    });
    expect(testRes.status).toBe(200);
    const testParsed = await parseJsonResponse(testRes, TestPushNotificationResponseSchema);
    expect(testParsed).toMatchObject({ ok: true, sent: 1, removed: 0, failed: 0 });

    const delRes = await SELF.fetch(
      `https://example.com/api/v1/notifications/subscriptions/${created.subscription.id}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${actorA.token}` },
      }
    );
    expect(delRes.status).toBe(200);
    const listAfter = await SELF.fetch("https://example.com/api/v1/notifications/subscriptions", {
      headers: { Authorization: `Bearer ${actorA.token}` },
    });
    expect(
      (await parseJsonResponse(listAfter, PushSubscriptionListResponseSchema)).subscriptions
    ).toHaveLength(0);
  });

  it("filters dispatch by category and project_id, tracks failures, and removes expired rows", async () => {
    const vapid = await generateVapidKeyPair();
    const pushEnv = {
      DB: env.DB,
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKeyRaw,
    };
    const projectA = await seedProject({ key: "AAA" });
    const projectB = await seedProject({ key: "BBB" });
    const actor = await seedActor({
      displayName: "Ops",
      role: "human",
      scopes: ["tasks:read"],
    });
    const keysA = await generateClientSubscriptionKeys();
    const keysB = await generateClientSubscriptionKeys();
    const keysWorker = await generateClientSubscriptionKeys();

    const subA = await upsertPushSubscription(env.DB, pushEnv, actor.actor.id, {
      endpoint: "https://fcm.googleapis.com/fcm/send/sub-proj-a",
      keys: { p256dh: keysA.p256dh, auth: keysA.auth },
      projectId: projectA.id,
      categories: { attention: true, state_change: false, worker: false },
    });
    const subB = await upsertPushSubscription(env.DB, pushEnv, actor.actor.id, {
      endpoint: "https://fcm.googleapis.com/fcm/send/sub-proj-b",
      keys: { p256dh: keysB.p256dh, auth: keysB.auth },
      projectId: projectB.id,
      categories: { attention: true, state_change: true, worker: false },
    });
    const subWorker = await upsertPushSubscription(env.DB, pushEnv, actor.actor.id, {
      endpoint: "https://push.apple.com/sub-global-worker",
      keys: { p256dh: keysWorker.p256dh, auth: keysWorker.auth },
      projectId: null,
      categories: { attention: true, state_change: true, worker: true },
    });

    const deliveredUrls: string[] = [];
    await dispatchPushForProjectEvent(
      pushEnv,
      {
        event: {
          kind: "work_item_transitioned",
          projectId: projectA.id,
          workItemId: "wi_1",
          fromStatus: "in_progress",
          toStatus: "quarantined",
          reason: "budget exceeded",
          timestamp: NOW_ISO,
        },
        seq: 1,
        projectKey: projectA.key,
        itemKey: "AAA-1",
      },
      async (url) => {
        const urlStr = String(url);
        deliveredUrls.push(urlStr);
        if (urlStr.includes("sub-proj-a")) {
          return new Response(null, { status: 410 });
        }
        return new Response(null, { status: 500 });
      }
    );

    expect(deliveredUrls.sort()).toEqual([
      "https://fcm.googleapis.com/fcm/send/sub-proj-a",
      "https://push.apple.com/sub-global-worker",
    ]);

    const rowA = await env.DB.prepare("SELECT id FROM push_subscriptions WHERE id = ?")
      .bind(subA.id)
      .first();
    expect(rowA).toBeNull();

    const rowWorker = await env.DB.prepare(
      "SELECT failure_count, last_error FROM push_subscriptions WHERE id = ?"
    )
      .bind(subWorker.id)
      .first<{ failure_count: number; last_error: string | null }>();
    expect(rowWorker?.failure_count).toBe(1);
    expect(rowWorker?.last_error).toBe("HTTP 500");

    const rowB = await env.DB.prepare(
      "SELECT failure_count FROM push_subscriptions WHERE id = ?"
    )
      .bind(subB.id)
      .first<{ failure_count: number }>();
    expect(rowB?.failure_count).toBe(0);

    const testResult = await sendTestPushNotification(
      env.DB,
      pushEnv,
      actor.actor.id,
      { subscriptionId: subWorker.id },
      async () => new Response(null, { status: 201 })
    );
    expect(testResult).toMatchObject({ ok: true, sent: 1, removed: 0, failed: 0 });
    const resetRow = await env.DB.prepare(
      "SELECT failure_count, last_sent_at, last_error FROM push_subscriptions WHERE id = ?"
    )
      .bind(subWorker.id)
      .first<{ failure_count: number; last_sent_at: string | null; last_error: string | null }>();
    expect(resetRow?.failure_count).toBe(0);
    expect(resetRow?.last_sent_at).not.toBeNull();
    expect(resetRow?.last_error).toBeNull();
  });

  it("dispatches non-blocking push events from ProjectCoordinatorDO for status edits and pr_event", async () => {
    const vapid = await generateVapidKeyPair();
    env.VAPID_PUBLIC_KEY = vapid.publicKey;
    env.VAPID_PRIVATE_KEY = vapid.privateKeyRaw;

    const project = await seedProject({ key: "DO" });
    const actor = await seedActor({
      displayName: "DO Operator",
      role: "human",
      scopes: ["tasks:read", "tasks:write"],
    });
    const keys = await generateClientSubscriptionKeys();
    await upsertPushSubscription(env.DB, env, actor.actor.id, {
      endpoint: TEST_ENDPOINT,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      projectId: project.id,
      categories: { attention: true, state_change: true, worker: false },
    });

    const delivered: Array<{ url: string; urgency: string | null; body: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const headers = new Headers(init?.headers);
      const encrypted = new Uint8Array(await new Response(init?.body).arrayBuffer());
      const payload = PushNotificationPayloadSchema.parse(
        JSON.parse(
          await decryptWebPushAes128Gcm(encrypted, keys.privateKey, keys.rawPub, keys.authBytes)
        )
      );
      delivered.push({ url: String(input), urgency: headers.get("Urgency"), body: payload.body });
      return new Response(null, { status: 201 });
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const settleBackgroundWork = await trackBackgroundWork(stub);
    const created = await stub.registerWorkItem({
      projectId: project.id,
      type: "feature",
      title: "Push test",
      specMarkdown: "Spec body",
      acceptanceCriteria: ["works"],
      status: "backlog",
      priority: 1,
      createdBy: actor.actor.id,
    });

    // Metadata-only edit must not trigger a push notification.
    await stub.updateWorkItem({
      workItemId: created.id,
      actorId: actor.actor.id,
      actorRole: actor.actor.role,
      title: "Push test updated",
    });

    // Status change must trigger a state_change push notification.
    await stub.updateWorkItem({
      workItemId: created.id,
      actorId: actor.actor.id,
      actorRole: actor.actor.role,
      status: "ready",
    });

    // Notifiable pr_event must trigger a push notification; opened and malformed must not.
    await stub.recordProjectEvent({
      projectId: project.id,
      workItemId: created.id,
      source: "pr",
      eventType: "pr_event",
      eventLine: "PR #12 merged",
      payload: { prNumber: 12, action: "merged" },
    });
    await stub.recordProjectEvent({
      projectId: project.id,
      workItemId: created.id,
      source: "pr",
      eventType: "pr_event",
      eventLine: "PR #12 opened",
      payload: { prNumber: 12, action: "opened" },
    });
    await stub.recordProjectEvent({
      projectId: project.id,
      workItemId: created.id,
      source: "pr",
      eventType: "pr_event",
      eventLine: "PR #12 comment",
      payload: { prNumber: 12 },
    });

    await settleBackgroundWork();
    expect(delivered.map((d) => d.body).sort()).toEqual([
      "Pull request #12 reported merged.",
      "Status updated from backlog to ready.",
    ]);
    expect(delivered.map((d) => d.url)).toEqual([TEST_ENDPOINT, TEST_ENDPOINT]);
    expect(delivered.every((d) => d.urgency === "normal")).toBe(true);
  });

  it("sends one push per dependency unlock despite companion transition events", async () => {
    const vapid = await generateVapidKeyPair();
    env.VAPID_PUBLIC_KEY = vapid.publicKey;
    env.VAPID_PRIVATE_KEY = vapid.privateKeyRaw;

    const project = await seedProject({ key: "UNL" });
    const actor = await seedActor({
      displayName: "DO Operator",
      role: "human",
      scopes: ["tasks:read", "tasks:write"],
    });
    const keys = await generateClientSubscriptionKeys();
    await upsertPushSubscription(env.DB, env, actor.actor.id, {
      endpoint: TEST_ENDPOINT,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      projectId: project.id,
      categories: { attention: true, state_change: true, worker: false },
    });

    const bodies: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const encrypted = new Uint8Array(await new Response(init?.body).arrayBuffer());
      const payload = PushNotificationPayloadSchema.parse(
        JSON.parse(
          await decryptWebPushAes128Gcm(encrypted, keys.privateKey, keys.rawPub, keys.authBytes)
        )
      );
      bodies.push(payload.body);
      return new Response(null, { status: 201 });
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const settleBackgroundWork = await trackBackgroundWork(stub);
    const takeBodies = async () => {
      await settleBackgroundWork();
      return bodies.splice(0).sort();
    };
    const register = (title: string) =>
      stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title,
        specMarkdown: "Spec body",
        acceptanceCriteria: ["works"],
        status: "ready",
        createdBy: actor.actor.id,
      });

    const blocker = await register("Blocker");
    const childA = await register("Child A");
    const childB = await register("Child B");
    await stub.addDependency(blocker.id, childA.id);
    await stub.addDependency(blocker.id, childB.id);
    // Standalone transitions still notify.
    expect(await takeBodies()).toEqual([`Blocked by ${blocker.id}`, `Blocked by ${blocker.id}`]);

    await stub.removeDependency(blocker.id, childA.id);
    expect(await takeBodies()).toEqual([
      "Dependency completed; 1 dependent work item is now ready.",
    ]);

    await stub.markMergedAndUnlock({
      workItemId: blocker.id,
      prNumber: 7,
      mergedAt: new Date().toISOString(),
    });
    expect(await takeBodies()).toEqual([
      "Dependency completed; 1 dependent work item is now ready.",
      "PR #7 merged",
    ]);
  });

  it("skips inactive actors and actors missing tasks:read during background dispatch", async () => {
    const vapid = await generateVapidKeyPair();
    const pushEnv = {
      DB: env.DB,
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKeyRaw,
    };
    const project = await seedProject({ key: "SEC" });
    const activeRead = await seedActor({
      displayName: "Active Reader",
      role: "human",
      scopes: ["tasks:read"],
    });
    const activeWildcard = await seedActor({
      displayName: "Active Wildcard",
      role: "human",
      scopes: ["tasks:*"],
    });
    const activeNoRead = await seedActor({
      displayName: "No Read",
      role: "human",
      scopes: ["projects:read"],
    });
    const inactiveActor = await seedActor({
      displayName: "Inactive",
      role: "human",
      scopes: ["tasks:read"],
    });
    await env.DB.prepare("UPDATE actors SET is_active = 0 WHERE id = ?")
      .bind(inactiveActor.actor.id)
      .run();

    const makeSub = async (actorId: string, suffix: string) => {
      const keys = await generateClientSubscriptionKeys();
      return upsertPushSubscription(env.DB, pushEnv, actorId, {
        endpoint: `https://fcm.googleapis.com/fcm/send/${suffix}`,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        projectId: project.id,
        categories: { attention: true, state_change: true, worker: false },
      });
    };

    await makeSub(activeRead.actor.id, "active-read");
    await makeSub(activeWildcard.actor.id, "active-wildcard");
    await makeSub(activeNoRead.actor.id, "active-no-read");
    await makeSub(inactiveActor.actor.id, "inactive-actor");
    await makeSub("cf-access-no-row@example.com", "cf-no-row");

    const deliveredUrls: string[] = [];
    await dispatchPushForProjectEvent(
      pushEnv,
      {
        event: {
          kind: "work_item_transitioned",
          projectId: project.id,
          workItemId: "wi_sec",
          fromStatus: "in_progress",
          toStatus: "quarantined",
          reason: "budget exceeded",
          timestamp: NOW_ISO,
        },
        seq: 42,
        projectKey: project.key,
        itemKey: "SEC-1",
      },
      async (url) => {
        deliveredUrls.push(String(url));
        return new Response(null, { status: 201 });
      }
    );

    expect(deliveredUrls.sort()).toEqual([
      "https://fcm.googleapis.com/fcm/send/active-read",
      "https://fcm.googleapis.com/fcm/send/active-wildcard",
      "https://fcm.googleapis.com/fcm/send/cf-no-row",
    ]);
  });
});
