import { z } from "zod";
import { ActorRoleSchema, ActorScopeSchema } from "./roles";
import { WorkerAgentRuntimeSchema, WorkerClientRoleSchema } from "./worker-protocol";

export const DEVICE_CODE_BYTES = 32;
export const DEVICE_USER_CODE_LENGTH = 8;
export const DEVICE_USER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const DEVICE_AUTH_DEFAULT_EXPIRES_IN_SECONDS = 600;
export const DEVICE_AUTH_MAX_EXPIRES_IN_SECONDS = 1800;
export const DEVICE_AUTH_POLL_INTERVAL_SECONDS = 5;
export const DEVICE_AUTH_POP_MAX_SKEW_SECONDS = 300;
export const DEVICE_AUTH_MAX_PENDING = 100;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const ACTOR_ID_RE = /^[a-zA-Z0-9._:@-]{2,100}$/;

export function normalizeUserCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}

export function formatUserCode(raw: string): string {
  const normalized = normalizeUserCode(raw);
  if (normalized.length !== DEVICE_USER_CODE_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

export function buildDeviceStartMessage(
  publicKeyFingerprint: string,
  timestamp: number
): string {
  return `projectz-device-auth-start\n${publicKeyFingerprint}\n${timestamp}`;
}

export function buildDeviceTokenMessage(deviceCode: string, timestamp: number): string {
  return `projectz-device-auth-token\n${deviceCode}\n${timestamp}`;
}

export function buildDeviceVerificationPath(userCode: string): string {
  return `/device?code=${encodeURIComponent(formatUserCode(userCode))}`;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64Url(input: string): Uint8Array {
  if (input.length === 0) {
    return new Uint8Array(0);
  }
  if (!BASE64URL_RE.test(input) || input.length % 4 === 1) {
    throw new Error("Invalid base64url string");
  }
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error("Invalid base64url string");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (encodeBase64Url(bytes) !== input) {
    throw new Error("Non-canonical base64url string");
  }
  return bytes;
}

export async function computePublicKeyFingerprint(spkiBytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(spkiBytes.byteLength);
  copy.set(spkiBytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return `SHA256:${encodeBase64Url(new Uint8Array(digest))}`;
}

export const DeviceEnrollmentStatusSchema = z.enum([
  "pending",
  "approved",
  "denied",
  "expired",
  "consumed",
]);
export type DeviceEnrollmentStatus = z.infer<typeof DeviceEnrollmentStatusSchema>;

export const DeviceAuthErrorCodeSchema = z.enum([
  "AUTHORIZATION_PENDING",
  "SLOW_DOWN",
  "ACCESS_DENIED",
  "EXPIRED_TOKEN",
  "ALREADY_CONSUMED",
  "INVALID_GRANT",
  "INVALID_PROOF",
  "RATE_LIMITED",
]);
export type DeviceAuthErrorCode = z.infer<typeof DeviceAuthErrorCodeSchema>;

export const DeviceEnrollmentRowSchema = z.object({
  id: z.string(),
  device_code_hash: z.string(),
  user_code: z.string(),
  status: DeviceEnrollmentStatusSchema,
  public_key_spki: z.string(),
  public_key_fingerprint: z.string(),
  device_name: z.string(),
  hostname: z.string(),
  requested_role: WorkerClientRoleSchema,
  requested_project: z.string().nullable(),
  lane: z.string().nullable(),
  runtime: WorkerAgentRuntimeSchema,
  review_focus: z.string().nullable(),
  is_advisory: z.number().int(),
  client_version: z.string().nullable(),
  interval_seconds: z.number().int(),
  last_polled_at: z.string().nullable(),
  expires_at: z.string(),
  approved_by: z.string().nullable(),
  approved_at: z.string().nullable(),
  approved_actor_id: z.string().nullable(),
  approved_project_id: z.string().nullable(),
  denied_by: z.string().nullable(),
  denied_at: z.string().nullable(),
  decision_note: z.string().nullable(),
  consumed_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type DeviceEnrollmentRow = z.infer<typeof DeviceEnrollmentRowSchema>;

export const DeviceEnrollmentSummarySchema = z.object({
  id: z.string(),
  userCode: z.string(),
  status: DeviceEnrollmentStatusSchema,
  publicKeyFingerprint: z.string(),
  deviceName: z.string(),
  hostname: z.string(),
  requestedRole: WorkerClientRoleSchema,
  requestedProject: z.string().nullable(),
  lane: z.string().nullable(),
  runtime: WorkerAgentRuntimeSchema,
  reviewFocus: z.string().nullable(),
  isAdvisory: z.boolean(),
  clientVersion: z.string().nullable(),
  expiresAt: z.string(),
  approvedBy: z.string().nullable(),
  approvedAt: z.string().nullable(),
  approvedActorId: z.string().nullable(),
  approvedProjectId: z.string().nullable(),
  deniedBy: z.string().nullable(),
  deniedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  consumedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DeviceEnrollmentSummary = z.infer<typeof DeviceEnrollmentSummarySchema>;

export const DeviceAuthStartInputSchema = z.object({
  publicKeySpki: z.string().min(40).max(200).regex(BASE64URL_RE, "Invalid base64url encoding"),
  publicKeyFingerprint: z.string().min(10).max(100).startsWith("SHA256:"),
  timestamp: z.number().int().positive(),
  signature: z.string().min(64).max(150).regex(BASE64URL_RE, "Invalid base64url encoding"),
  deviceName: z.string().trim().min(1).max(120),
  hostname: z.string().trim().min(1).max(120),
  requestedRole: WorkerClientRoleSchema.default("builder"),
  requestedProject: z.string().trim().min(1).max(120).nullable().optional(),
  lane: z.string().trim().min(1).max(80).nullable().optional(),
  runtime: WorkerAgentRuntimeSchema.default("agy"),
  reviewFocus: z.string().trim().min(1).max(60).nullable().optional(),
  isAdvisory: z.boolean().default(false),
  clientVersion: z.string().trim().min(1).max(40).nullable().optional(),
  expiresIn: z.number().int().min(60).max(DEVICE_AUTH_MAX_EXPIRES_IN_SECONDS).optional(),
});
export type DeviceAuthStartInput = z.infer<typeof DeviceAuthStartInputSchema>;

export const DeviceAuthStartResponseSchema = z.object({
  deviceCode: z.string(),
  userCode: z.string(),
  verificationUri: z.string(),
  verificationUriComplete: z.string(),
  expiresIn: z.number().int().positive(),
  expiresAt: z.string(),
  interval: z.number().int().positive(),
  publicKeyFingerprint: z.string(),
});
export type DeviceAuthStartResponse = z.infer<typeof DeviceAuthStartResponseSchema>;

export const DeviceAuthTokenInputSchema = z.object({
  deviceCode: z.string().min(20).max(200),
  timestamp: z.number().int().positive(),
  signature: z.string().min(64).max(150).regex(BASE64URL_RE, "Invalid base64url encoding"),
});
export type DeviceAuthTokenInput = z.infer<typeof DeviceAuthTokenInputSchema>;

export const DeviceAuthTokenSuccessResponseSchema = z.object({
  status: z.literal("approved"),
  token: z.string(),
  actorId: z.string(),
  displayName: z.string(),
  role: ActorRoleSchema,
  scopes: z.array(ActorScopeSchema),
  tokenPrefix: z.string(),
  projectId: z.string().nullable(),
  projectKey: z.string().nullable(),
  publicKeyFingerprint: z.string(),
  serverUrl: z.string(),
});
export type DeviceAuthTokenSuccessResponse = z.infer<
  typeof DeviceAuthTokenSuccessResponseSchema
>;

export const ApproveDeviceEnrollmentInputSchema = z.object({
  actorId: z
    .string()
    .regex(ACTOR_ID_RE, "Actor ID must be 2-100 chars matching [a-zA-Z0-9._:@-]")
    .optional(),
  displayName: z.string().trim().min(1).max(120).optional(),
  role: ActorRoleSchema.optional(),
  scopes: z.array(ActorScopeSchema).min(1).optional(),
  projectId: z.string().trim().min(1).max(100).nullable().optional(),
  decisionNote: z.string().trim().min(1).max(500).nullable().optional(),
});
export type ApproveDeviceEnrollmentInput = z.infer<
  typeof ApproveDeviceEnrollmentInputSchema
>;

export const DenyDeviceEnrollmentInputSchema = z.object({
  decisionNote: z.string().trim().min(1).max(500).nullable().optional(),
});
export type DenyDeviceEnrollmentInput = z.infer<typeof DenyDeviceEnrollmentInputSchema>;

export const ApproveDeviceEnrollmentResponseSchema = z.object({
  enrollment: DeviceEnrollmentSummarySchema,
  actor: z.object({
    id: z.string(),
    displayName: z.string(),
    role: ActorRoleSchema,
    scopes: z.array(ActorScopeSchema),
    isActive: z.boolean(),
    hasToken: z.boolean(),
    tokenPrefix: z.string().nullable(),
    tokenRotatedAt: z.string().nullable(),
    publicKeyFingerprint: z.string().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string().nullable(),
  }),
});
export type ApproveDeviceEnrollmentResponse = z.infer<
  typeof ApproveDeviceEnrollmentResponseSchema
>;

export const DenyDeviceEnrollmentResponseSchema = z.object({
  enrollment: DeviceEnrollmentSummarySchema,
});
export type DenyDeviceEnrollmentResponse = z.infer<
  typeof DenyDeviceEnrollmentResponseSchema
>;

export const DeviceEnrollmentsListResponseSchema = z.object({
  enrollments: z.array(DeviceEnrollmentSummarySchema),
});
export type DeviceEnrollmentsListResponse = z.infer<
  typeof DeviceEnrollmentsListResponseSchema
>;

export const DeviceEnrollmentDetailResponseSchema = z.object({
  enrollment: DeviceEnrollmentSummarySchema,
});
export type DeviceEnrollmentDetailResponse = z.infer<
  typeof DeviceEnrollmentDetailResponseSchema
>;
