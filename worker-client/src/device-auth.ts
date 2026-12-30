import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type DeviceAuthStartResponse,
  DeviceAuthStartResponseSchema,
  type DeviceAuthTokenSuccessResponse,
  DeviceAuthTokenSuccessResponseSchema,
  buildDeviceStartMessage,
  buildDeviceTokenMessage,
  computePublicKeyFingerprint,
  decodeBase64Url,
  encodeBase64Url,
  formatUserCode,
} from "../../src/domain/device-auth";
import { HttpUrlSchema } from "../../src/domain/schemas";
import {
  type WorkerAgentRuntime,
  type WorkerClientRole,
  WorkerClientRoleSchema,
} from "../../src/domain/worker-protocol";
import { renderQrTerminal } from "./qrcode";

export const DEFAULT_DEVICE_KEY_FILENAME = "device-key.json";
export const DEFAULT_PENDING_AUTH_FILENAME = "pending-device-auth.json";

const SLOW_DOWN_INCREMENT_SECONDS = 5;
const MAX_POLL_INTERVAL_SECONDS = 30;
const MAX_TRANSIENT_ERROR_LENGTH = 160;

export const DeviceKeyPairSchema = z.object({
  version: z.literal(1),
  algorithm: z.literal("ed25519"),
  publicKeySpki: z.string().min(40),
  privateKeyPkcs8: z.string().min(40),
  publicKeyFingerprint: z.string().startsWith("SHA256:"),
  createdAt: z.string().min(1),
});
export type DeviceKeyPair = z.infer<typeof DeviceKeyPairSchema>;

export const PendingDeviceAuthSchema = z.object({
  version: z.literal(1),
  serverUrl: HttpUrlSchema.transform((val) => val.replace(/\/+$/, "")),
  slug: z.string().trim().min(1),
  deviceCode: z.string().min(20),
  userCode: z.string().min(4),
  verificationUriComplete: z.string().min(1),
  publicKeyFingerprint: z.string().startsWith("SHA256:"),
  expiresAt: z.string().min(1),
  interval: z.number().int().positive(),
  role: WorkerClientRoleSchema,
  project: z.string().trim().min(1).optional(),
  keyFilePath: z.string().min(1),
});
export type PendingDeviceAuth = z.infer<typeof PendingDeviceAuthSchema>;

const DeviceAuthApiErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

export type PollDeviceAuthResult =
  | { status: "approved"; data: DeviceAuthTokenSuccessResponse }
  | { status: "pending"; message: string }
  | { status: "slow_down"; message: string }
  | { status: "retry"; message: string }
  | {
      status:
        | "denied"
        | "expired"
        | "already_consumed"
        | "invalid_grant"
        | "invalid_proof";
      code: string;
      message: string;
    };

export interface RequestDeviceAuthStartParams {
  serverUrl: string;
  keyPair: DeviceKeyPair;
  deviceName: string;
  hostname: string;
  role: WorkerClientRole;
  project?: string;
  lane?: string;
  runtime: WorkerAgentRuntime;
  reviewFocus?: string;
  isAdvisory?: boolean;
  clientVersion?: string;
  expiresIn?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface PollDeviceAuthTokenParams {
  serverUrl: string;
  keyPair: DeviceKeyPair;
  deviceCode: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface SaveApprovedCredentialsParams {
  configDir: string;
  slug: string;
  serverUrl: string;
  tokenData: DeviceAuthTokenSuccessResponse;
}

export interface RunDeviceAuthSetupOptions {
  configDir: string;
  serverUrl?: string;
  slug?: string;
  project?: string;
  role?: WorkerClientRole;
  deviceName?: string;
  hostname: string;
  lane?: string;
  runtime?: WorkerAgentRuntime;
  reviewFocus?: string;
  isAdvisory?: boolean;
  clientVersion?: string;
  expiresIn?: number;
  keyFilePath?: string;
  pendingFilePath?: string;
  forceNewKey?: boolean;
  noQr?: boolean;
  noWait?: boolean;
  resume?: boolean;
  signal?: AbortSignal;
  writeOutput?: (text: string) => void;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetchImpl?: typeof fetch;
}

export type RunDeviceAuthSetupResult =
  | {
      status: "pending";
      start: DeviceAuthStartResponse;
      keyFilePath: string;
      pendingFilePath: string;
      slug: string;
      serverUrl: string;
    }
  | {
      status: "approved";
      tokenData: DeviceAuthTokenSuccessResponse;
      tokensFilePath: string;
      keyFilePath: string;
      slug: string;
      serverUrl: string;
    };

function normalizeServerUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeSlugSegment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^\.+|\.+$/g, "");
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") {
    return "";
  }
  return cleaned;
}

export function deriveDefaultSlug(params: {
  slug?: string;
  project?: string;
  url: string;
  hostname: string;
}): string {
  if (params.slug !== undefined) {
    const explicit = sanitizeSlugSegment(params.slug);
    if (explicit.length > 0) {
      return explicit;
    }
  }
  if (params.project !== undefined) {
    const fromProject = sanitizeSlugSegment(params.project);
    if (fromProject.length > 0) {
      return fromProject;
    }
  }
  try {
    const parsedUrl = new URL(params.url);
    const fromUrlHost = sanitizeSlugSegment(parsedUrl.hostname);
    if (fromUrlHost.length > 0) {
      return fromUrlHost;
    }
  } catch {
    // Fall through to hostname fallback
  }
  return sanitizeSlugSegment(params.hostname) || "projectz";
}

export function writePrivateFileAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dir, 0o700);
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
    if (process.platform !== "win32") {
      chmodSync(filePath, 0o600);
    }
  } catch (error) {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }
    throw error;
  }
}

export async function generateDeviceKeyPair(): Promise<DeviceKeyPair> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const spkiBytes = new Uint8Array(publicKey);
  const pkcs8Bytes = new Uint8Array(privateKey);
  const publicKeyFingerprint = await computePublicKeyFingerprint(spkiBytes);

  return {
    version: 1,
    algorithm: "ed25519",
    publicKeySpki: encodeBase64Url(spkiBytes),
    privateKeyPkcs8: encodeBase64Url(pkcs8Bytes),
    publicKeyFingerprint,
    createdAt: new Date().toISOString(),
  };
}

export async function loadOrCreateDeviceKey(
  keyFilePath: string,
  options?: { forceNew?: boolean }
): Promise<{ keyPair: DeviceKeyPair; created: boolean }> {
  if (!options?.forceNew && existsSync(keyFilePath)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(keyFilePath, "utf8"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read device key file ${keyFilePath}: ${message}`);
    }
    const parsed = DeviceKeyPairSchema.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `Invalid device key file ${keyFilePath}: ${parsed.error.issues.map((i) => i.message).join("; ")}`
      );
    }
    return { keyPair: parsed.data, created: false };
  }

  const keyPair = await generateDeviceKeyPair();
  writePrivateFileAtomic(keyFilePath, `${JSON.stringify(keyPair, null, 2)}\n`);
  return { keyPair, created: true };
}

export function signDeviceMessage(privateKeyPkcs8: string, message: string): string {
  const derBytes = decodeBase64Url(privateKeyPkcs8);
  const keyObj = createPrivateKey({
    key: Buffer.from(derBytes),
    format: "der",
    type: "pkcs8",
  });
  const signature = sign(null, Buffer.from(message, "utf8"), keyObj);
  return encodeBase64Url(new Uint8Array(signature));
}

export function savePendingDeviceAuth(filePath: string, session: PendingDeviceAuth): void {
  writePrivateFileAtomic(filePath, `${JSON.stringify(session, null, 2)}\n`);
}

export function loadPendingDeviceAuth(filePath: string): PendingDeviceAuth | undefined {
  if (!existsSync(filePath)) {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read pending device auth session ${filePath}: ${message}`);
  }
  const parsed = PendingDeviceAuthSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Invalid pending device auth session ${filePath}: ${parsed.error.issues.map((i) => i.message).join("; ")}`
    );
  }
  return parsed.data;
}

export function clearPendingDeviceAuth(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  try {
    unlinkSync(filePath);
  } catch {
    // Ignore if already removed concurrently
  }
}

export function saveApprovedCredentials(params: SaveApprovedCredentialsParams): string {
  const normalizedServerUrl = normalizeServerUrl(params.serverUrl);
  const tokensFilePath = path.join(params.configDir, `${params.slug}-tokens.json`);

  let existing: Record<string, unknown> = {};
  if (existsSync(tokensFilePath)) {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(readFileSync(tokensFilePath, "utf8"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read existing tokens file ${tokensFilePath}: ${message}`);
    }
    if (!isPlainObject(parsedRaw)) {
      throw new Error(`Existing tokens file ${tokensFilePath} must contain a JSON object`);
    }
    existing = parsedRaw;
  }

  const existingBaseUrl =
    typeof existing.baseUrl === "string" ? normalizeServerUrl(existing.baseUrl) : undefined;
  if (existingBaseUrl !== undefined && existingBaseUrl !== normalizedServerUrl) {
    throw new Error(
      `Tokens file ${tokensFilePath} already belongs to ${existingBaseUrl}. Pass a different --slug to avoid overwriting credentials for another server.`
    );
  }

  const existingActors = isPlainObject(existing.actors) ? existing.actors : {};
  const nextActors: Record<string, unknown> = {
    ...existingActors,
    [params.tokenData.actorId]: {
      id: params.tokenData.actorId,
      displayName: params.tokenData.displayName,
      role: params.tokenData.role,
      scopes: params.tokenData.scopes,
      token: params.tokenData.token,
      publicKeyFingerprint: params.tokenData.publicKeyFingerprint,
    },
  };

  const nextDoc: Record<string, unknown> = {
    ...existing,
    baseUrl: normalizedServerUrl,
    actors: nextActors,
  };

  if (params.tokenData.projectId !== null) {
    nextDoc.projectId = params.tokenData.projectId;
  }

  writePrivateFileAtomic(tokensFilePath, `${JSON.stringify(nextDoc, null, 2)}\n`);
  return tokensFilePath;
}

async function parseErrorResponse(response: Response): Promise<{ code: string; message: string }> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    return {
      code: `HTTP_${response.status}`,
      message: response.statusText || `HTTP ${response.status}`,
    };
  }
  try {
    const json: unknown = JSON.parse(text);
    const parsed = DeviceAuthApiErrorBodySchema.safeParse(json);
    if (parsed.success) {
      return parsed.data.error;
    }
  } catch {
    // Non-JSON error body
  }
  return {
    code: `HTTP_${response.status}`,
    message: text.trim() || response.statusText || `HTTP ${response.status}`,
  };
}

function formatTransientErrorMessage(raw: string, fallback: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const text = collapsed.length > 0 ? collapsed : fallback;
  if (text.length <= MAX_TRANSIENT_ERROR_LENGTH) {
    return text;
  }
  return `${text.slice(0, MAX_TRANSIENT_ERROR_LENGTH - 3).trimEnd()}...`;
}

export async function requestDeviceAuthStart(
  params: RequestDeviceAuthStartParams
): Promise<DeviceAuthStartResponse> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const serverUrl = normalizeServerUrl(params.serverUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signDeviceMessage(
    params.keyPair.privateKeyPkcs8,
    buildDeviceStartMessage(params.keyPair.publicKeyFingerprint, timestamp)
  );

  const body: Record<string, unknown> = {
    publicKeySpki: params.keyPair.publicKeySpki,
    publicKeyFingerprint: params.keyPair.publicKeyFingerprint,
    timestamp,
    signature,
    deviceName: params.deviceName,
    hostname: params.hostname,
    requestedRole: params.role,
    requestedProject: params.project ?? null,
    lane: params.lane ?? null,
    runtime: params.runtime,
    reviewFocus: params.reviewFocus ?? null,
    isAdvisory: params.isAdvisory ?? false,
    clientVersion: params.clientVersion ?? null,
  };
  if (params.expiresIn !== undefined) {
    body.expiresIn = params.expiresIn;
  }

  const response = await fetchImpl(`${serverUrl}/api/v1/device-auth/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: params.signal,
  });

  if (!response.ok) {
    const err = await parseErrorResponse(response);
    throw new Error(`Device auth start failed (${err.code}): ${err.message}`);
  }

  const rawJson: unknown = await response.json();
  const parsed = DeviceAuthStartResponseSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new Error(
      `Invalid device auth start response: ${parsed.error.issues.map((i) => i.message).join("; ")}`
    );
  }
  return parsed.data;
}

export async function pollDeviceAuthToken(
  params: PollDeviceAuthTokenParams
): Promise<PollDeviceAuthResult> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const serverUrl = normalizeServerUrl(params.serverUrl);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signDeviceMessage(
    params.keyPair.privateKeyPkcs8,
    buildDeviceTokenMessage(params.deviceCode, timestamp)
  );

  let response: Response;
  try {
    response = await fetchImpl(`${serverUrl}/api/v1/device-auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceCode: params.deviceCode,
        timestamp,
        signature,
      }),
      signal: params.signal,
    });
  } catch (error) {
    if (params.signal?.aborted) {
      throw error;
    }
    const raw = error instanceof Error ? error.message : String(error);
    return {
      status: "retry",
      message: formatTransientErrorMessage(raw, "Network error"),
    };
  }

  if (response.ok) {
    const rawJson: unknown = await response.json();
    const parsed = DeviceAuthTokenSuccessResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new Error(
        `Invalid device auth token response: ${parsed.error.issues.map((i) => i.message).join("; ")}`
      );
    }
    return { status: "approved", data: parsed.data };
  }

  if (response.status >= 500 || response.status === 429) {
    const err = await parseErrorResponse(response);
    const statusLabel = `HTTP ${response.status}`;
    const detail = formatTransientErrorMessage(err.message, "");
    const message =
      detail.length === 0 || detail === statusLabel
        ? statusLabel
        : formatTransientErrorMessage(`${statusLabel}: ${detail}`, statusLabel);
    return { status: "retry", message };
  }

  const err = await parseErrorResponse(response);
  switch (err.code) {
    case "AUTHORIZATION_PENDING":
      return { status: "pending", message: err.message };
    case "SLOW_DOWN":
      return { status: "slow_down", message: err.message };
    case "ACCESS_DENIED":
      return { status: "denied", code: err.code, message: err.message };
    case "EXPIRED_TOKEN":
      return { status: "expired", code: err.code, message: err.message };
    case "ALREADY_CONSUMED":
      return { status: "already_consumed", code: err.code, message: err.message };
    case "INVALID_GRANT":
      return { status: "invalid_grant", code: err.code, message: err.message };
    case "INVALID_PROOF":
      return { status: "invalid_proof", code: err.code, message: err.message };
    default:
      throw new Error(`Device auth poll failed (${err.code}): ${err.message}`);
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Device setup cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("Device setup cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function formatEnrollmentBanner(params: {
  verificationUriComplete: string;
  userCode: string;
  publicKeyFingerprint: string;
  expiresAt: string;
  noQr: boolean;
}): string {
  const lines: string[] = [
    "",
    "Authorize this worker in your browser:",
    `  URL:         ${params.verificationUriComplete}`,
    `  User code:   ${formatUserCode(params.userCode)}`,
    `  Key print:   ${params.publicKeyFingerprint}`,
    `  Expires at:  ${params.expiresAt}`,
  ];

  if (!params.noQr) {
    try {
      const qr = renderQrTerminal(params.verificationUriComplete, {
        quietZone: 2,
        invert: true,
      });
      lines.push("", qr);
    } catch {
      lines.push("  (QR code omitted: verification URL exceeds QR capacity)");
    }
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

export async function runDeviceAuthSetup(
  options: RunDeviceAuthSetupOptions
): Promise<RunDeviceAuthSetupResult> {
  const writeOutput = options.writeOutput ?? ((text: string) => process.stdout.write(text));
  const sleepFn = options.sleepFn ?? defaultSleep;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const noQr = options.noQr ?? false;
  const noWait = options.noWait ?? false;

  const defaultKeyFilePath = options.keyFilePath ?? path.join(options.configDir, DEFAULT_DEVICE_KEY_FILENAME);
  const pendingFilePath =
    options.pendingFilePath ?? path.join(options.configDir, DEFAULT_PENDING_AUTH_FILENAME);

  let serverUrl: string;
  let slug: string;
  let role: WorkerClientRole;
  let keyFilePath: string;
  let keyPair: DeviceKeyPair;
  let start: DeviceAuthStartResponse;

  if (options.resume) {
    const pending = loadPendingDeviceAuth(pendingFilePath);
    if (!pending) {
      throw new Error(
        `No pending device authorization session found at ${pendingFilePath}. Run 'projectz-builder setup' first.`
      );
    }
    serverUrl = normalizeServerUrl(options.serverUrl ?? pending.serverUrl);
    slug = deriveDefaultSlug({
      slug: options.slug ?? pending.slug,
      project: options.project ?? pending.project,
      url: serverUrl,
      hostname: options.hostname,
    });
    role = options.role ?? pending.role;
    keyFilePath = options.keyFilePath ?? pending.keyFilePath;
    const loaded = await loadOrCreateDeviceKey(keyFilePath, { forceNew: false });
    keyPair = loaded.keyPair;
    if (keyPair.publicKeyFingerprint !== pending.publicKeyFingerprint) {
      throw new Error(
        `Device key fingerprint mismatch for pending session (expected ${pending.publicKeyFingerprint}, got ${keyPair.publicKeyFingerprint}).`
      );
    }
    const expiresIn = Math.max(1, Math.floor((Date.parse(pending.expiresAt) - Date.now()) / 1000));
    start = {
      deviceCode: pending.deviceCode,
      userCode: pending.userCode,
      verificationUri: `${serverUrl}/device`,
      verificationUriComplete: pending.verificationUriComplete,
      expiresIn,
      expiresAt: pending.expiresAt,
      interval: pending.interval,
      publicKeyFingerprint: pending.publicKeyFingerprint,
    };
    writeOutput(`Resuming pending device authorization (${formatUserCode(start.userCode)})...\n`);
  } else {
    if (!options.serverUrl) {
      throw new Error("Control plane URL is required (--url or PROJECTZ_URL).");
    }
    serverUrl = normalizeServerUrl(options.serverUrl);
    role = options.role ?? "builder";
    slug = deriveDefaultSlug({
      slug: options.slug,
      project: options.project,
      url: serverUrl,
      hostname: options.hostname,
    });
    keyFilePath = defaultKeyFilePath;
    const loaded = await loadOrCreateDeviceKey(keyFilePath, { forceNew: options.forceNewKey });
    keyPair = loaded.keyPair;

    start = await requestDeviceAuthStart({
      serverUrl,
      keyPair,
      deviceName: options.deviceName ?? options.hostname,
      hostname: options.hostname,
      role,
      project: options.project,
      lane: options.lane,
      runtime: options.runtime ?? "agy",
      reviewFocus: options.reviewFocus,
      isAdvisory: options.isAdvisory,
      clientVersion: options.clientVersion,
      expiresIn: options.expiresIn,
      fetchImpl,
      signal: options.signal,
    });

    const pendingSession: PendingDeviceAuth = {
      version: 1,
      serverUrl,
      slug,
      deviceCode: start.deviceCode,
      userCode: start.userCode,
      verificationUriComplete: start.verificationUriComplete,
      publicKeyFingerprint: start.publicKeyFingerprint,
      expiresAt: start.expiresAt,
      interval: start.interval,
      role,
      project: options.project,
      keyFilePath,
    };
    savePendingDeviceAuth(pendingFilePath, pendingSession);
  }

  writeOutput(
    formatEnrollmentBanner({
      verificationUriComplete: start.verificationUriComplete,
      userCode: start.userCode,
      publicKeyFingerprint: start.publicKeyFingerprint,
      expiresAt: start.expiresAt,
      noQr,
    })
  );

  if (noWait) {
    return {
      status: "pending",
      start,
      keyFilePath,
      pendingFilePath,
      slug,
      serverUrl,
    };
  }

  let intervalSeconds = start.interval;
  let transientRetryCount = 0;
  let nextSleepSeconds = intervalSeconds;
  const expiresAtMs = Date.parse(start.expiresAt);
  writeOutput("Waiting for approval...\n");

  while (true) {
    if (options.signal?.aborted) {
      throw new Error("Device setup cancelled");
    }
    const remainingMs = Number.isFinite(expiresAtMs)
      ? expiresAtMs - Date.now()
      : Number.POSITIVE_INFINITY;
    if (remainingMs <= 0) {
      clearPendingDeviceAuth(pendingFilePath);
      throw new Error("Device authorization code has expired. Run setup again.");
    }

    await sleepFn(Math.min(nextSleepSeconds * 1000, remainingMs), options.signal);

    const outcome = await pollDeviceAuthToken({
      serverUrl,
      keyPair,
      deviceCode: start.deviceCode,
      fetchImpl,
      signal: options.signal,
    });

    if (outcome.status === "pending") {
      transientRetryCount = 0;
      nextSleepSeconds = intervalSeconds;
      continue;
    }
    if (outcome.status === "slow_down") {
      transientRetryCount = 0;
      intervalSeconds = Math.min(
        MAX_POLL_INTERVAL_SECONDS,
        intervalSeconds + SLOW_DOWN_INCREMENT_SECONDS
      );
      nextSleepSeconds = intervalSeconds;
      continue;
    }
    if (outcome.status === "retry") {
      const retryDelaySeconds = Math.min(
        MAX_POLL_INTERVAL_SECONDS,
        intervalSeconds * 2 ** Math.min(transientRetryCount, 6)
      );
      transientRetryCount += 1;
      nextSleepSeconds = retryDelaySeconds;
      writeOutput(
        `Transient poll error (${outcome.message}); retrying in ${retryDelaySeconds}s...\n`
      );
      continue;
    }
    if (outcome.status === "approved") {
      const tokensFilePath = saveApprovedCredentials({
        configDir: options.configDir,
        slug,
        serverUrl,
        tokenData: outcome.data,
      });
      clearPendingDeviceAuth(pendingFilePath);
      const nextCommand =
        role === "reviewer"
          ? "projectz-reviewer"
          : role === "pm"
            ? "projectz-pm"
            : "projectz-builder";
      writeOutput(
        [
          `Approved! Actor: ${outcome.data.actorId} (${outcome.data.role})`,
          `Credentials saved to: ${tokensFilePath}`,
          `Start worker with: ${nextCommand}`,
          "",
        ].join("\n")
      );
      return {
        status: "approved",
        tokenData: outcome.data,
        tokensFilePath,
        keyFilePath,
        slug,
        serverUrl,
      };
    }

    clearPendingDeviceAuth(pendingFilePath);
    throw new Error(`Device authorization failed (${outcome.code}): ${outcome.message}`);
  }
}
