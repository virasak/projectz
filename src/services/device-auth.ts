import { z } from "zod";
import { generateApiToken, sha256Hex } from "../auth/crypto";
import {
  generateDeviceCode,
  generateUserCode,
  verifyEd25519Proof,
} from "../auth/device-auth";
import {
  type ApproveDeviceEnrollmentInput,
  type ApproveDeviceEnrollmentResponse,
  DEVICE_AUTH_DEFAULT_EXPIRES_IN_SECONDS,
  DEVICE_AUTH_MAX_PENDING,
  DEVICE_AUTH_POLL_INTERVAL_SECONDS,
  type DenyDeviceEnrollmentInput,
  type DenyDeviceEnrollmentResponse,
  type DeviceAuthErrorCode,
  type DeviceAuthStartInput,
  type DeviceAuthStartResponse,
  type DeviceAuthTokenInput,
  type DeviceAuthTokenSuccessResponse,
  DeviceEnrollmentRowSchema,
  type DeviceEnrollmentRow,
  type DeviceEnrollmentStatus,
  type DeviceEnrollmentSummary,
  buildDeviceStartMessage,
  buildDeviceTokenMessage,
  buildDeviceVerificationPath,
  formatUserCode,
  normalizeUserCode,
} from "../domain/device-auth";
import {
  ActorRowSchema,
  ActorScopeSchema,
  ROLE_DEFAULT_SCOPES,
} from "../domain/schemas";
import type { ActorRecord, ActorScope, AuthenticatedActor } from "../domain/types";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";
import { parseJsonWithSchema } from "../lib/json";

const MAX_USER_CODE_ATTEMPTS = 5;
const LIST_LIMIT = 100;
const MAX_PENDING_PER_KEY = 3;

const CountRowSchema = z.object({
  cnt: z.coerce.number().int().nonnegative(),
});

const IdRowSchema = z.object({
  id: z.string(),
});

const ProjectKeyRowSchema = z.object({
  key: z.string(),
});

const ActorKeyFingerprintRowSchema = z.object({
  id: z.string(),
  public_key_fingerprint: z.string(),
});

export type DeviceAuthProtocolStatus = 400 | 401 | 429;

export class DeviceAuthProtocolError extends Error {
  readonly statusCode: DeviceAuthProtocolStatus;
  readonly code: DeviceAuthErrorCode;
  readonly detailMessage: string;

  constructor(
    statusCode: DeviceAuthProtocolStatus,
    code: DeviceAuthErrorCode,
    message: string
  ) {
    super(`[${code}] ${message}`);
    this.name = "DeviceAuthProtocolError";
    this.statusCode = statusCode;
    this.code = code;
    this.detailMessage = message;
  }
}

function isUniqueConstraintError(error: unknown, column?: string): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const message = error.message;
  if (!message.includes("UNIQUE constraint failed")) {
    return false;
  }
  return column ? message.includes(column) : true;
}

function dedupeScopes(scopes: readonly ActorScope[]): ActorScope[] {
  const seen = new Set<ActorScope>();
  const deduped: ActorScope[] = [];
  for (const scope of scopes) {
    if (!seen.has(scope)) {
      seen.add(scope);
      deduped.push(scope);
    }
  }
  return deduped;
}

function slugifyHost(hostname: string): string {
  const slug = hostname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return slug || "node";
}

function assertHttpOrigin(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new DomainError("BAD_REQUEST", "Invalid base URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new DomainError("BAD_REQUEST", "Base URL must use http or https");
  }
  return parsed.origin;
}

export function resolveVerificationBaseUrl(
  env: { APP_BASE_URL?: string },
  requestUrl: string
): string {
  const configured = env.APP_BASE_URL?.trim().replace(/\/+$/, "");
  if (configured) {
    assertHttpOrigin(configured);
    return configured;
  }
  return assertHttpOrigin(requestUrl);
}

export async function expireStaleDeviceEnrollments(
  db: D1Database,
  nowIso: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE worker_device_enrollments
       SET status = 'expired', updated_at = ?
       WHERE status = 'pending' AND expires_at <= ?`
    )
    .bind(nowIso, nowIso)
    .run();
}

export function mapDeviceEnrollmentRow(rawRow: unknown): DeviceEnrollmentSummary {
  const row = DeviceEnrollmentRowSchema.parse(rawRow);
  return {
    id: row.id,
    userCode: formatUserCode(row.user_code),
    status: row.status,
    publicKeyFingerprint: row.public_key_fingerprint,
    deviceName: row.device_name,
    hostname: row.hostname,
    requestedRole: row.requested_role,
    requestedProject: row.requested_project,
    lane: row.lane,
    runtime: row.runtime,
    reviewFocus: row.review_focus,
    isAdvisory: row.is_advisory === 1,
    clientVersion: row.client_version,
    expiresAt: row.expires_at,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    approvedActorId: row.approved_actor_id,
    approvedProjectId: row.approved_project_id,
    deniedBy: row.denied_by,
    deniedAt: row.denied_at,
    decisionNote: row.decision_note,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function findEnrollmentRowByCodeOrId(
  db: D1Database,
  codeOrId: string
): Promise<DeviceEnrollmentRow | null> {
  const trimmed = codeOrId.trim();
  const normalizedCode = normalizeUserCode(trimmed);
  const raw = await db
    .prepare(
      `SELECT * FROM worker_device_enrollments
       WHERE id = ? OR user_code = ?
       LIMIT 1`
    )
    .bind(trimmed, normalizedCode)
    .first();
  if (!raw) {
    return null;
  }
  return DeviceEnrollmentRowSchema.parse(raw);
}

export async function startDeviceAuth(
  db: D1Database,
  env: { APP_BASE_URL?: string },
  input: DeviceAuthStartInput,
  requestUrl: string
): Promise<DeviceAuthStartResponse> {
  try {
    await verifyEd25519Proof({
      publicKeySpki: input.publicKeySpki,
      publicKeyFingerprint: input.publicKeyFingerprint,
      message: buildDeviceStartMessage(input.publicKeyFingerprint, input.timestamp),
      timestamp: input.timestamp,
      signature: input.signature,
    });
  } catch (error) {
    const message =
      error instanceof DomainError
        ? error.detailMessage
        : "Invalid proof of possession";
    throw new DeviceAuthProtocolError(401, "INVALID_PROOF", message);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await expireStaleDeviceEnrollments(db, nowIso);

  const keyCountRaw = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM worker_device_enrollments
       WHERE status = 'pending' AND public_key_fingerprint = ?`
    )
    .bind(input.publicKeyFingerprint)
    .first();
  if (CountRowSchema.parse(keyCountRaw).cnt >= MAX_PENDING_PER_KEY) {
    throw new DeviceAuthProtocolError(
      429,
      "RATE_LIMITED",
      "Too many pending device authorization requests for this key"
    );
  }

  const countRaw = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM worker_device_enrollments WHERE status = 'pending'`
    )
    .first();
  const countRow = CountRowSchema.parse(countRaw);
  if (countRow.cnt >= DEVICE_AUTH_MAX_PENDING) {
    throw new DeviceAuthProtocolError(
      429,
      "RATE_LIMITED",
      "Too many pending device authorization requests"
    );
  }

  const baseUrl = resolveVerificationBaseUrl(env, requestUrl);
  const deviceCode = generateDeviceCode();
  const deviceCodeHash = await sha256Hex(deviceCode);
  const id = generateUlid(nowMs);
  const expiresIn = input.expiresIn ?? DEVICE_AUTH_DEFAULT_EXPIRES_IN_SECONDS;
  const expiresAt = new Date(nowMs + expiresIn * 1000).toISOString();

  let userCode: string | null = null;
  for (let attempt = 0; attempt < MAX_USER_CODE_ATTEMPTS; attempt++) {
    const candidate = generateUserCode();
    try {
      await db
        .prepare(
          `INSERT INTO worker_device_enrollments (
            id, device_code_hash, user_code, status,
            public_key_spki, public_key_fingerprint,
            device_name, hostname, requested_role, requested_project,
            lane, runtime, review_focus, is_advisory, client_version,
            interval_seconds, expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          deviceCodeHash,
          candidate,
          input.publicKeySpki,
          input.publicKeyFingerprint,
          input.deviceName,
          input.hostname,
          input.requestedRole,
          input.requestedProject ?? null,
          input.lane ?? null,
          input.runtime,
          input.reviewFocus ?? null,
          input.isAdvisory ? 1 : 0,
          input.clientVersion ?? null,
          DEVICE_AUTH_POLL_INTERVAL_SECONDS,
          expiresAt,
          nowIso,
          nowIso
        )
        .run();
      userCode = candidate;
      break;
    } catch (error) {
      if (
        attempt < MAX_USER_CODE_ATTEMPTS - 1 &&
        isUniqueConstraintError(error, "user_code")
      ) {
        continue;
      }
      throw error;
    }
  }

  if (!userCode) {
    throw new DeviceAuthProtocolError(
      429,
      "RATE_LIMITED",
      "Could not allocate a unique user code"
    );
  }

  return {
    deviceCode,
    userCode: formatUserCode(userCode),
    verificationUri: `${baseUrl}/device`,
    verificationUriComplete: `${baseUrl}${buildDeviceVerificationPath(userCode)}`,
    expiresIn,
    expiresAt,
    interval: DEVICE_AUTH_POLL_INTERVAL_SECONDS,
    publicKeyFingerprint: input.publicKeyFingerprint,
  };
}

export async function pollDeviceAuthToken(
  db: D1Database,
  env: { APP_BASE_URL?: string },
  input: DeviceAuthTokenInput,
  requestUrl: string
): Promise<DeviceAuthTokenSuccessResponse> {
  const deviceCodeHash = await sha256Hex(input.deviceCode);
  const rawRow = await db
    .prepare(
      `SELECT * FROM worker_device_enrollments WHERE device_code_hash = ? LIMIT 1`
    )
    .bind(deviceCodeHash)
    .first();

  if (!rawRow) {
    throw new DeviceAuthProtocolError(
      400,
      "INVALID_GRANT",
      "Unknown or invalid device code"
    );
  }

  const row = DeviceEnrollmentRowSchema.parse(rawRow);
  try {
    await verifyEd25519Proof({
      publicKeySpki: row.public_key_spki,
      publicKeyFingerprint: row.public_key_fingerprint,
      message: buildDeviceTokenMessage(input.deviceCode, input.timestamp),
      timestamp: input.timestamp,
      signature: input.signature,
    });
  } catch (error) {
    const message =
      error instanceof DomainError
        ? error.detailMessage
        : "Invalid proof of possession";
    throw new DeviceAuthProtocolError(401, "INVALID_PROOF", message);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (Date.parse(row.expires_at) <= nowMs) {
    if (row.status === "pending" || row.status === "approved") {
      await db
        .prepare(
          `UPDATE worker_device_enrollments
           SET status = 'expired', updated_at = ?
           WHERE id = ? AND status IN ('pending', 'approved')`
        )
        .bind(nowIso, row.id)
        .run();
    }
    throw new DeviceAuthProtocolError(
      400,
      "EXPIRED_TOKEN",
      "Device authorization code has expired"
    );
  }

  switch (row.status) {
    case "denied":
      throw new DeviceAuthProtocolError(
        400,
        "ACCESS_DENIED",
        "Device authorization request was denied"
      );
    case "expired":
      throw new DeviceAuthProtocolError(
        400,
        "EXPIRED_TOKEN",
        "Device authorization code has expired"
      );
    case "consumed":
      throw new DeviceAuthProtocolError(
        400,
        "ALREADY_CONSUMED",
        "Device authorization code has already been used"
      );
    case "pending": {
      const minIntervalMs = Math.max(0, row.interval_seconds - 1) * 1000;
      const isTooFast =
        row.last_polled_at !== null &&
        nowMs - Date.parse(row.last_polled_at) < minIntervalMs;
      if (isTooFast) {
        throw new DeviceAuthProtocolError(
          400,
          "SLOW_DOWN",
          "Polling too fast; wait before retrying"
        );
      }
      await db
        .prepare(
          `UPDATE worker_device_enrollments
           SET last_polled_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`
        )
        .bind(nowIso, nowIso, row.id)
        .run();
      throw new DeviceAuthProtocolError(
        400,
        "AUTHORIZATION_PENDING",
        "Waiting for administrator approval"
      );
    }
    case "approved": {
      if (!row.approved_actor_id) {
        throw new DeviceAuthProtocolError(
          400,
          "ACCESS_DENIED",
          "Approved actor is no longer active"
        );
      }

      const actorRaw = await db
        .prepare(
          `SELECT id, display_name, role, token_hash, token_prefix, token_rotated_at,
                  scopes_json, is_active, created_at, updated_at
           FROM actors WHERE id = ? LIMIT 1`
        )
        .bind(row.approved_actor_id)
        .first();

      if (!actorRaw) {
        throw new DeviceAuthProtocolError(
          400,
          "ACCESS_DENIED",
          "Approved actor is no longer active"
        );
      }

      const actorRow = ActorRowSchema.parse(actorRaw);
      if (actorRow.is_active !== 1) {
        throw new DeviceAuthProtocolError(
          400,
          "ACCESS_DENIED",
          "Approved actor is no longer active"
        );
      }

      const consumeResult = await db
        .prepare(
          `UPDATE worker_device_enrollments
           SET status = 'consumed', consumed_at = ?, updated_at = ?
           WHERE id = ? AND status = 'approved' AND expires_at > ?`
        )
        .bind(nowIso, nowIso, row.id, nowIso)
        .run();

      if (consumeResult.meta.changes !== 1) {
        throw new DeviceAuthProtocolError(
          400,
          "ALREADY_CONSUMED",
          "Device authorization code has already been used"
        );
      }

      const token = generateApiToken();
      const tokenHash = await sha256Hex(token);
      const tokenPrefix = token.slice(0, 8);

      const updateActorResult = await db
        .prepare(
          `UPDATE actors
           SET token_hash = ?, token_prefix = ?, token_rotated_at = ?, updated_at = ?
           WHERE id = ? AND is_active = 1`
        )
        .bind(tokenHash, tokenPrefix, nowIso, nowIso, actorRow.id)
        .run();

      if (updateActorResult.meta.changes !== 1) {
        await db
          .prepare(
            `UPDATE worker_device_enrollments
             SET status = 'approved', consumed_at = NULL, updated_at = ?
             WHERE id = ? AND status = 'consumed'`
          )
          .bind(new Date().toISOString(), row.id)
          .run();
        throw new DeviceAuthProtocolError(
          400,
          "ACCESS_DENIED",
          "Approved actor is no longer active"
        );
      }

      let projectKey: string | null = null;
      if (row.approved_project_id) {
        const projectRaw = await db
          .prepare(`SELECT key FROM projects WHERE id = ? LIMIT 1`)
          .bind(row.approved_project_id)
          .first();
        if (projectRaw) {
          projectKey = ProjectKeyRowSchema.parse(projectRaw).key;
        }
      }

      return {
        status: "approved",
        token,
        actorId: actorRow.id,
        displayName: actorRow.display_name,
        role: actorRow.role,
        scopes: parseJsonWithSchema(
          actorRow.scopes_json,
          z.array(ActorScopeSchema),
          "actors.scopes_json"
        ),
        tokenPrefix,
        projectId: row.approved_project_id,
        projectKey,
        publicKeyFingerprint: row.public_key_fingerprint,
        serverUrl: resolveVerificationBaseUrl(env, requestUrl),
      };
    }
  }
}

export async function listDeviceEnrollments(
  db: D1Database,
  filter?: { status?: DeviceEnrollmentStatus }
): Promise<DeviceEnrollmentSummary[]> {
  await expireStaleDeviceEnrollments(db, new Date().toISOString());
  const result = filter?.status
    ? await db
        .prepare(
          `SELECT * FROM worker_device_enrollments
           WHERE status = ?
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .bind(filter.status, LIST_LIMIT)
        .all()
    : await db
        .prepare(
          `SELECT * FROM worker_device_enrollments
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .bind(LIST_LIMIT)
        .all();
  return result.results.map((row) => mapDeviceEnrollmentRow(row));
}

export async function getDeviceEnrollmentByCodeOrId(
  db: D1Database,
  codeOrId: string
): Promise<DeviceEnrollmentSummary> {
  await expireStaleDeviceEnrollments(db, new Date().toISOString());
  const row = await findEnrollmentRowByCodeOrId(db, codeOrId);
  if (!row) {
    throw new DomainError(
      "NOT_FOUND",
      `Device enrollment '${codeOrId}' not found`
    );
  }
  return mapDeviceEnrollmentRow(row);
}

export async function approveDeviceEnrollment(
  db: D1Database,
  codeOrId: string,
  input: ApproveDeviceEnrollmentInput,
  actingActor: AuthenticatedActor
): Promise<ApproveDeviceEnrollmentResponse> {
  const nowIso = new Date().toISOString();
  await expireStaleDeviceEnrollments(db, nowIso);

  const row = await findEnrollmentRowByCodeOrId(db, codeOrId);
  if (!row) {
    throw new DomainError(
      "NOT_FOUND",
      `Device enrollment '${codeOrId}' not found`
    );
  }
  if (row.status !== "pending") {
    throw new DomainError("CONFLICT", "Enrollment request is no longer pending");
  }

  const role =
    input.role ??
    (row.requested_role === "reviewer"
      ? "reviewer_agent"
      : row.requested_role === "triage"
        ? "triage_agent"
        : "builder_agent");
  const scopes = dedupeScopes(input.scopes ?? ROLE_DEFAULT_SCOPES[role]);
  const displayName = input.displayName ?? row.device_name;

  let projectId: string | null = null;
  if (input.projectId !== undefined) {
    if (input.projectId !== null) {
      const projectRaw = await db
        .prepare(`SELECT id FROM projects WHERE id = ? LIMIT 1`)
        .bind(input.projectId)
        .first();
      if (!projectRaw) {
        throw new DomainError(
          "NOT_FOUND",
          `Project '${input.projectId}' not found`
        );
      }
      projectId = IdRowSchema.parse(projectRaw).id;
    }
  } else if (row.requested_project) {
    const projectRaw = await db
      .prepare(
        `SELECT id FROM projects WHERE id = ? OR LOWER(key) = LOWER(?) LIMIT 1`
      )
      .bind(row.requested_project, row.requested_project)
      .first();
    if (projectRaw) {
      projectId = IdRowSchema.parse(projectRaw).id;
    }
  }

  const rolePrefix =
    row.requested_role === "reviewer"
      ? "rev"
      : row.requested_role === "triage"
        ? "tri"
        : "wrk";
  const actorId =
    input.actorId ??
    `${rolePrefix}-${slugifyHost(row.hostname)}-${generateUlid().slice(-6).toLowerCase()}`;
  const decisionNote = input.decisionNote ?? null;

  const updateResult = await db
    .prepare(
      `UPDATE worker_device_enrollments
       SET status = 'approved',
           approved_by = ?,
           approved_at = ?,
           approved_actor_id = ?,
           approved_project_id = ?,
           decision_note = ?,
           updated_at = ?
       WHERE id = ? AND status = 'pending' AND expires_at > ?`
    )
    .bind(
      actingActor.id,
      nowIso,
      actorId,
      projectId,
      decisionNote,
      nowIso,
      row.id,
      nowIso
    )
    .run();

  if (updateResult.meta.changes !== 1) {
    throw new DomainError("CONFLICT", "Enrollment request is no longer pending");
  }

  try {
    await db
      .prepare(
        `INSERT INTO actors (
          id, display_name, role, token_hash, token_prefix, token_rotated_at,
          scopes_json, is_active, public_key_spki, public_key_fingerprint,
          created_at, updated_at
        ) VALUES (?, ?, ?, NULL, NULL, NULL, ?, 1, ?, ?, ?, ?)`
      )
      .bind(
        actorId,
        displayName,
        role,
        JSON.stringify(scopes),
        row.public_key_spki,
        row.public_key_fingerprint,
        nowIso,
        nowIso
      )
      .run();
  } catch (error) {
    await db
      .prepare(
        `UPDATE worker_device_enrollments
         SET status = 'pending',
             approved_by = NULL,
             approved_at = NULL,
             approved_actor_id = NULL,
             approved_project_id = NULL,
             decision_note = NULL,
             updated_at = ?
         WHERE id = ? AND approved_actor_id = ?`
      )
      .bind(new Date().toISOString(), row.id, actorId)
      .run();
    if (isUniqueConstraintError(error)) {
      throw new DomainError("CONFLICT", `Actor '${actorId}' already exists`);
    }
    throw error;
  }

  const updatedRaw = await db
    .prepare(`SELECT * FROM worker_device_enrollments WHERE id = ? LIMIT 1`)
    .bind(row.id)
    .first();

  return {
    enrollment: mapDeviceEnrollmentRow(updatedRaw),
    actor: {
      id: actorId,
      displayName,
      role,
      scopes,
      isActive: true,
      hasToken: false,
      tokenPrefix: null,
      tokenRotatedAt: null,
      publicKeyFingerprint: row.public_key_fingerprint,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  };
}

export async function denyDeviceEnrollment(
  db: D1Database,
  codeOrId: string,
  input: DenyDeviceEnrollmentInput,
  actingActor: AuthenticatedActor
): Promise<DenyDeviceEnrollmentResponse> {
  const nowIso = new Date().toISOString();
  await expireStaleDeviceEnrollments(db, nowIso);

  const row = await findEnrollmentRowByCodeOrId(db, codeOrId);
  if (!row) {
    throw new DomainError(
      "NOT_FOUND",
      `Device enrollment '${codeOrId}' not found`
    );
  }
  if (row.status !== "pending") {
    throw new DomainError("CONFLICT", "Enrollment request is no longer pending");
  }

  const updateResult = await db
    .prepare(
      `UPDATE worker_device_enrollments
       SET status = 'denied',
           denied_by = ?,
           denied_at = ?,
           decision_note = ?,
           updated_at = ?
       WHERE id = ? AND status = 'pending' AND expires_at > ?`
    )
    .bind(actingActor.id, nowIso, input.decisionNote ?? null, nowIso, row.id, nowIso)
    .run();

  if (updateResult.meta.changes !== 1) {
    throw new DomainError("CONFLICT", "Enrollment request is no longer pending");
  }

  const updatedRaw = await db
    .prepare(`SELECT * FROM worker_device_enrollments WHERE id = ? LIMIT 1`)
    .bind(row.id)
    .first();

  return {
    enrollment: mapDeviceEnrollmentRow(updatedRaw),
  };
}

export async function attachActorKeyFingerprints(
  db: D1Database,
  actors: ActorRecord[]
): Promise<ActorRecord[]> {
  if (actors.length === 0) {
    return actors;
  }
  const result = await db
    .prepare(
      `SELECT id, public_key_fingerprint
       FROM actors
       WHERE public_key_fingerprint IS NOT NULL`
    )
    .all();
  if (result.results.length === 0) {
    return actors;
  }
  const fingerprints = new Map<string, string>();
  for (const raw of result.results) {
    const row = ActorKeyFingerprintRowSchema.parse(raw);
    fingerprints.set(row.id, row.public_key_fingerprint);
  }
  return actors.map((actor) => {
    const fingerprint = fingerprints.get(actor.id);
    return fingerprint ? { ...actor, publicKeyFingerprint: fingerprint } : actor;
  });
}
