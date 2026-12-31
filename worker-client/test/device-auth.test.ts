import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeBase64Url } from "../../src/domain/device-auth";
import { isVersionRequest, parseWorkerSetupArgs, resolveSetupConnectConfig } from "../src/config";
import {
  DEFAULT_DEVICE_KEY_FILENAME,
  DEFAULT_PENDING_AUTH_FILENAME,
  generateDeviceKeyPair,
  loadOrCreateDeviceKey,
  loadPendingDeviceAuth,
  pollDeviceAuthToken,
  runDeviceAuthSetup,
  saveApprovedCredentials,
  signDeviceMessage,
  writePrivateFileAtomic,
} from "../src/device-auth";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "projectz-device-auth-test-"));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      handler(req, Buffer.concat(chunks).toString("utf8"), res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

afterEach(async () => {
  vi.useRealTimers();
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("device-auth", () => {
  it("generates, persists with 0600 permissions, reuses, and regenerates Ed25519 keys", async () => {
    const configDir = createTempDir();
    const keyPath = path.join(configDir, DEFAULT_DEVICE_KEY_FILENAME);

    const first = await loadOrCreateDeviceKey(keyPath);
    expect(first.created).toBe(true);
    expect(first.keyPair.publicKeyFingerprint.startsWith("SHA256:")).toBe(true);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);

    const second = await loadOrCreateDeviceKey(keyPath);
    expect(second.created).toBe(false);
    expect(second.keyPair.publicKeyFingerprint).toBe(first.keyPair.publicKeyFingerprint);

    const third = await loadOrCreateDeviceKey(keyPath, { forceNew: true });
    expect(third.created).toBe(true);
    expect(third.keyPair.publicKeyFingerprint).not.toBe(first.keyPair.publicKeyFingerprint);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
  });

  it("separates unreadable device files from malformed JSON, invalid schemas, and non-object tokens", async () => {
    const dir = createTempDir();
    const unreadableKey = path.join(dir, "key-dir");
    mkdirSync(unreadableKey);
    await expect(loadOrCreateDeviceKey(unreadableKey)).rejects.toThrow(
      /Failed to read device key file/
    );

    const badJsonKey = path.join(dir, "bad-key.json");
    writeFileSync(badJsonKey, "{");
    await expect(loadOrCreateDeviceKey(badJsonKey)).rejects.toThrow(/Invalid JSON/);

    const badSchemaKey = path.join(dir, "schema-key.json");
    writeFileSync(badSchemaKey, "{}");
    await expect(loadOrCreateDeviceKey(badSchemaKey)).rejects.toThrow(/Invalid schema/);

    const pendingPath = path.join(dir, "pending.json");
    writeFileSync(pendingPath, "not-json");
    expect(() => loadPendingDeviceAuth(pendingPath)).toThrow(/Invalid JSON/);
    writeFileSync(pendingPath, "[]");
    expect(() => loadPendingDeviceAuth(pendingPath)).toThrow(/Invalid schema/);

    const unreadablePending = path.join(dir, "pending-dir");
    mkdirSync(unreadablePending);
    expect(() => loadPendingDeviceAuth(unreadablePending)).toThrow(
      /Failed to read pending device auth session/
    );

    const configDir = createTempDir();
    const tokensFile = path.join(configDir, "slug-tokens.json");
    const tokenData = {
      status: "approved" as const,
      token: "apm_new_secret",
      actorId: "new-actor",
      displayName: "New Actor",
      role: "builder_agent" as const,
      scopes: ["projects:read" as const],
      tokenPrefix: "apm_new_",
      projectId: "proj_new",
      projectKey: "NEW",
      publicKeyFingerprint: "SHA256:newfp",
      serverUrl: "https://new.example.com",
    };
    writeFileSync(tokensFile, "[1,2]");
    expect(() =>
      saveApprovedCredentials({
        configDir,
        slug: "slug",
        serverUrl: "https://new.example.com",
        tokenData,
      })
    ).toThrow(/must contain a JSON object/);
    expect(readFileSync(tokensFile, "utf8")).toBe("[1,2]");

    writeFileSync(tokensFile, "{");
    expect(() =>
      saveApprovedCredentials({
        configDir,
        slug: "slug",
        serverUrl: "https://new.example.com",
        tokenData,
      })
    ).toThrow(/Invalid JSON/);
  });

  it("signs messages that verify with Web Crypto Ed25519", async () => {
    const keyPair = await generateDeviceKeyPair();
    const message = "projectz-device-auth-start\ntest\n1700000000";
    const signatureB64 = signDeviceMessage(keyPair.privateKeyPkcs8, message);

    const spkiBytes = decodeBase64Url(keyPair.publicKeySpki);
    const sigBytes = decodeBase64Url(signatureB64);
    expect(sigBytes.byteLength).toBe(64);

    const spkiCopy = new Uint8Array(new ArrayBuffer(spkiBytes.byteLength));
    spkiCopy.set(spkiBytes);
    const sigCopy = new Uint8Array(new ArrayBuffer(sigBytes.byteLength));
    sigCopy.set(sigBytes);
    const msgBytes = new TextEncoder().encode(message);

    const publicKey = await crypto.subtle.importKey("spki", spkiCopy, { name: "Ed25519" }, false, [
      "verify",
    ]);
    const valid = await crypto.subtle.verify({ name: "Ed25519" }, publicKey, sigCopy, msgBytes);
    expect(valid).toBe(true);
  });

  it("handles pending -> slow_down backoff -> approved and preserves sibling reviewer actor", async () => {
    const configDir = createTempDir();
    const tokensPath = path.join(configDir, "acme-tokens.json");
    let pollCount = 0;

    const serverUrl = await startMockServer((req, _body, res) => {
      if (req.url === "/api/v1/device-auth/start") {
        sendJson(res, 201, {
          deviceCode: "devcode_1234567890abcdefghij",
          userCode: "ABCD-EFGH",
          verificationUri: "https://pz.test/device",
          verificationUriComplete: "https://pz.test/device?code=ABCD-EFGH",
          expiresIn: 600,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          interval: 5,
          publicKeyFingerprint: "SHA256:ignored",
        });
        return;
      }
      if (req.url === "/api/v1/device-auth/token") {
        pollCount += 1;
        if (pollCount === 1) {
          sendJson(res, 400, {
            error: { code: "AUTHORIZATION_PENDING", message: "Still waiting" },
          });
          return;
        }
        if (pollCount === 2) {
          sendJson(res, 400, {
            error: { code: "SLOW_DOWN", message: "Slow down" },
          });
          return;
        }
        sendJson(res, 200, {
          status: "approved",
          token: "pz_builder_token_123",
          actorId: "acme-builder",
          displayName: "Acme Builder",
          role: "builder_agent",
          scopes: ["tasks:read", "tasks:claim", "tasks:write"],
          tokenPrefix: "pz_build",
          projectId: "proj-acme",
          projectKey: "ACME",
          publicKeyFingerprint: "SHA256:builderfp",
          serverUrl,
        });
        return;
      }
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "not found" } });
    });

    writeFileSync(
      tokensPath,
      JSON.stringify({
        baseUrl: serverUrl,
        repoId: "repo-123",
        actors: {
          "acme-reviewer": {
            id: "acme-reviewer",
            displayName: "Acme Reviewer",
            role: "reviewer_agent",
            scopes: ["work_items:read"],
            token: "pz_reviewer_token_456",
          },
        },
      }),
      { mode: 0o600 }
    );
    chmodSync(tokensPath, 0o600);

    const sleeps: number[] = [];
    const outputChunks: string[] = [];

    const result = await runDeviceAuthSetup({
      configDir,
      serverUrl,
      slug: "acme",
      hostname: "devbox",
      role: "builder",
      writeOutput: (chunk) => outputChunks.push(chunk),
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(result.status).toBe("approved");
    expect(sleeps).toEqual([5000, 5000, 10_000]);
    expect(outputChunks.join("")).toContain("█");
    expect(outputChunks.join("")).toContain("ABCD-EFGH");

    expect(statSync(tokensPath).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(tokensPath, "utf8")) as {
      baseUrl: string;
      repoId: string;
      projectId: string;
      actors: Record<string, Record<string, unknown>>;
    };
    expect(saved.baseUrl).toBe(serverUrl);
    expect(saved.repoId).toBe("repo-123");
    expect(saved.projectId).toBe("proj-acme");
    expect(saved.actors["acme-reviewer"]?.token).toBe("pz_reviewer_token_456");
    expect(saved.actors["acme-builder"]?.token).toBe("pz_builder_token_123");
    expect(saved.actors["acme-builder"]?.publicKeyFingerprint).toBe("SHA256:builderfp");

    expect(existsSync(path.join(configDir, DEFAULT_PENDING_AUTH_FILENAME))).toBe(false);
  });

  it("suppresses QR output when noQr is true", async () => {
    const configDir = createTempDir();
    const serverUrl = await startMockServer((req, _body, res) => {
      if (req.url === "/api/v1/device-auth/start") {
        sendJson(res, 201, {
          deviceCode: "devcode_noqr_1234567890abcdef",
          userCode: "WXYZ-2345",
          verificationUri: "https://pz.test/device",
          verificationUriComplete: "https://pz.test/device?code=WXYZ-2345",
          expiresIn: 600,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          interval: 5,
          publicKeyFingerprint: "SHA256:noqr",
        });
        return;
      }
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "not found" } });
    });

    const output: string[] = [];
    const result = await runDeviceAuthSetup({
      configDir,
      serverUrl,
      slug: "noqr",
      hostname: "devbox",
      noQr: true,
      noWait: true,
      writeOutput: (chunk) => output.push(chunk),
    });

    expect(result.status).toBe("pending");
    expect(output.join("")).not.toContain("█");
    expect(output.join("")).toContain("WXYZ-2345");
  });

  it("supports --no-wait followed by --resume and clears pending session", async () => {
    const configDir = createTempDir();
    let startCalls = 0;

    const serverUrl = await startMockServer((req, body, res) => {
      if (req.url === "/api/v1/device-auth/start") {
        startCalls += 1;
        const parsed = JSON.parse(body) as { publicKeyFingerprint: string };
        sendJson(res, 201, {
          deviceCode: "devcode_resume_1234567890abcd",
          userCode: "RESM-2345",
          verificationUri: "https://pz.test/device",
          verificationUriComplete: "https://pz.test/device?code=RESM-2345",
          expiresIn: 600,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          interval: 5,
          publicKeyFingerprint: parsed.publicKeyFingerprint,
        });
        return;
      }
      if (req.url === "/api/v1/device-auth/token") {
        sendJson(res, 200, {
          status: "approved",
          token: "pz_resumed_token",
          actorId: "resumed-builder",
          displayName: "Resumed Builder",
          role: "builder_agent",
          scopes: ["tasks:read", "tasks:claim"],
          tokenPrefix: "pz_resum",
          projectId: null,
          projectKey: null,
          publicKeyFingerprint: "SHA256:fp",
          serverUrl,
        });
        return;
      }
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "not found" } });
    });

    const first = await runDeviceAuthSetup({
      configDir,
      serverUrl,
      slug: "resumed",
      hostname: "devbox",
      noWait: true,
      noQr: true,
      writeOutput: () => {},
    });
    expect(first.status).toBe("pending");
    const pendingPath = path.join(configDir, DEFAULT_PENDING_AUTH_FILENAME);
    expect(existsSync(pendingPath)).toBe(true);
    expect(loadPendingDeviceAuth(pendingPath)?.userCode).toBe("RESM-2345");

    const resumed = await runDeviceAuthSetup({
      configDir,
      hostname: "devbox",
      resume: true,
      noQr: true,
      writeOutput: () => {},
      sleepFn: async () => {},
    });
    expect(resumed.status).toBe("approved");
    expect(startCalls).toBe(1);
    expect(existsSync(pendingPath)).toBe(false);
  });

  it("clears pending session and throws clearly on denied and expired responses", async () => {
    for (const [code, message] of [
      ["ACCESS_DENIED", "Request denied by admin"],
      ["EXPIRED_TOKEN", "Enrollment expired"],
    ] as const) {
      const configDir = createTempDir();
      const serverUrl = await startMockServer((req, _body, res) => {
        if (req.url === "/api/v1/device-auth/start") {
          sendJson(res, 201, {
            deviceCode: "devcode_fail_1234567890abcdef",
            userCode: "FAIL-2345",
            verificationUri: "https://pz.test/device",
            verificationUriComplete: "https://pz.test/device?code=FAIL-2345",
            expiresIn: 600,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            interval: 5,
            publicKeyFingerprint: "SHA256:fp",
          });
          return;
        }
        sendJson(res, 400, { error: { code, message } });
      });

      await expect(
        runDeviceAuthSetup({
          configDir,
          serverUrl,
          slug: "failcase",
          hostname: "devbox",
          noQr: true,
          writeOutput: () => {},
          sleepFn: async () => {},
        })
      ).rejects.toThrow(new RegExp(code));

      expect(existsSync(path.join(configDir, DEFAULT_PENDING_AUTH_FILENAME))).toBe(false);
    }
  });

  it("parses setup CLI flags, allows --resume without --url, and auto-resolves repo/env config", () => {
    const configDir = createTempDir();
    const repoDir = createTempDir();

    writeFileSync(
      path.join(repoDir, ".projectz.json"),
      JSON.stringify({
        url: "https://cp.example.com",
        projectKey: "PROJ",
        slug: "proj-slug",
      })
    );
    writeFileSync(
      path.join(configDir, "proj-slug-tokens.json"),
      JSON.stringify({
        baseUrl: "https://cp.example.com",
        actors: {
          "proj-slug-builder": {
            id: "proj-slug-builder",
            role: "builder_agent",
            token: "pz_existing_builder",
          },
        },
      })
    );

    const parsedAuto = parseWorkerSetupArgs(
      ["--role", "reviewer", "--no-qr", "--new-key", "--connect", "--expires-in", "900"],
      {
        PROJECTZ_CONFIG_DIR: configDir,
      },
      { cwd: repoDir }
    );
    expect(parsedAuto.help).toBe(false);
    if (!parsedAuto.help) {
      expect(parsedAuto.config.url).toBe("https://cp.example.com");
      expect(parsedAuto.config.project).toBe("PROJ");
      expect(parsedAuto.config.slug).toBe("proj-slug");
      expect(parsedAuto.config.role).toBe("reviewer");
      expect(parsedAuto.config.noQr).toBe(true);
      expect(parsedAuto.config.newKey).toBe(true);
      expect(parsedAuto.config.connect).toBe(true);
      expect(parsedAuto.config.expiresIn).toBe(900);
    }

    const pendingPath = path.join(configDir, DEFAULT_PENDING_AUTH_FILENAME);
    writeFileSync(
      pendingPath,
      JSON.stringify({
        version: 1,
        serverUrl: "https://pending.example.com",
        slug: "pending-slug",
        deviceCode: "devcode_pending_1234567890abc",
        userCode: "PEND-2345",
        verificationUriComplete: "https://pending.example.com/device?code=PEND-2345",
        publicKeyFingerprint: "SHA256:pendingfp",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        interval: 5,
        role: "reviewer",
        keyFilePath: path.join(configDir, DEFAULT_DEVICE_KEY_FILENAME),
      })
    );

    const parsedResume = parseWorkerSetupArgs(
      ["--resume"],
      { PROJECTZ_CONFIG_DIR: configDir },
      { cwd: createTempDir() }
    );
    expect(parsedResume.help).toBe(false);
    if (!parsedResume.help) {
      expect(parsedResume.config.url).toBe("https://pending.example.com");
      expect(parsedResume.config.slug).toBe("pending-slug");
      expect(parsedResume.config.role).toBe("reviewer");
      expect(parsedResume.config.resume).toBe(true);
    }

    expect(() =>
      parseWorkerSetupArgs(
        ["--url", "https://cp.example.com", "--no-wait", "--connect"],
        { PROJECTZ_CONFIG_DIR: configDir },
        { cwd: createTempDir() }
      )
    ).toThrow(/--connect cannot be combined with --no-wait/);
  });

  it("refuses to overwrite existing tokens belonging to a different server origin", () => {
    const configDir = createTempDir();
    const tokensFile = path.join(configDir, "shared-tokens.json");
    const originalContent = JSON.stringify({
      baseUrl: "https://old.example.com",
      projectId: "proj_old",
      actors: {
        "old-actor": {
          id: "old-actor",
          displayName: "Old Actor",
          role: "builder_agent",
          scopes: ["projects:read"],
          token: "apm_old_secret",
        },
      },
    });
    writeFileSync(tokensFile, originalContent);

    expect(() =>
      saveApprovedCredentials({
        configDir,
        slug: "shared",
        serverUrl: "https://new.example.com",
        tokenData: {
          status: "approved",
          token: "apm_new_secret",
          actorId: "new-actor",
          displayName: "New Actor",
          role: "builder_agent",
          scopes: ["projects:read", "tasks:read"],
          tokenPrefix: "apm_new_",
          projectId: "proj_new",
          projectKey: "NEW",
          publicKeyFingerprint: "SHA256:newfp",
          serverUrl: "https://new.example.com",
        },
      })
    ).toThrow(/already belongs to https:\/\/old\.example\.com.*--slug/);

    expect(readFileSync(tokensFile, "utf8")).toBe(originalContent);
  });

  it("tightens existing configDir permissions to 0700 without changing parent directory", () => {
    const parentDir = createTempDir();
    const configDir = path.join(parentDir, "config");
    mkdirSync(configDir, { mode: 0o755 });
    if (process.platform !== "win32") {
      chmodSync(parentDir, 0o755);
      chmodSync(configDir, 0o755);
      expect(statSync(parentDir).mode & 0o777).toBe(0o755);
      expect(statSync(configDir).mode & 0o777).toBe(0o755);
    }

    const filePath = path.join(configDir, "secret.json");
    writePrivateFileAtomic(filePath, '{"ok":true}\n');

    expect(readFileSync(filePath, "utf8")).toBe('{"ok":true}\n');
    if (process.platform !== "win32") {
      expect(statSync(parentDir).mode & 0o777).toBe(0o755);
      expect(statSync(configDir).mode & 0o777).toBe(0o700);
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }
  });

  it("retries transient network error, HTTP 503 HTML, and HTTP 429 JSON responses until approved", async () => {
    const configDir = createTempDir();
    const serverUrl = "https://cp.example.com";
    const keyPair = await generateDeviceKeyPair();
    const html503 = "<html><body>\n  503 Service Unavailable\n</body></html>";

    const directNetworkRetry = await pollDeviceAuthToken({
      serverUrl,
      keyPair,
      deviceCode: "devcode_retry_1234567890abcdef",
      fetchImpl: async () => {
        throw new TypeError("fetch failed\nECONNRESET");
      },
    });
    expect(directNetworkRetry).toEqual({
      status: "retry",
      message: "fetch failed ECONNRESET",
    });

    const directHtml503Retry = await pollDeviceAuthToken({
      serverUrl,
      keyPair,
      deviceCode: "devcode_retry_1234567890abcdef",
      fetchImpl: async () =>
        new Response(html503, { status: 503, headers: { "Content-Type": "text/html" } }),
    });
    expect(directHtml503Retry).toEqual({
      status: "retry",
      message: "HTTP 503: <html><body> 503 Service Unavailable </body></html>",
    });

    const directBare503Retry = await pollDeviceAuthToken({
      serverUrl,
      keyPair,
      deviceCode: "devcode_retry_1234567890abcdef",
      fetchImpl: async () => new Response("", { status: 503 }),
    });
    expect(directBare503Retry).toEqual({
      status: "retry",
      message: "HTTP 503",
    });

    const directLong502Retry = await pollDeviceAuthToken({
      serverUrl,
      keyPair,
      deviceCode: "devcode_retry_1234567890abcdef",
      fetchImpl: async () => new Response(`<html>${"x".repeat(400)}</html>`, { status: 502 }),
    });
    expect(directLong502Retry.status).toBe("retry");
    if (directLong502Retry.status === "retry") {
      expect(directLong502Retry.message.startsWith("HTTP 502: ")).toBe(true);
      expect(directLong502Retry.message.length).toBeLessThanOrEqual(160);
    }

    const direct429Retry = await pollDeviceAuthToken({
      serverUrl,
      keyPair,
      deviceCode: "devcode_retry_1234567890abcdef",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many requests" } }),
          { status: 429, headers: { "Content-Type": "application/json" } }
        ),
    });
    expect(direct429Retry).toEqual({
      status: "retry",
      message: "HTTP 429: Too many requests",
    });

    let pollCount = 0;
    const outputChunks: string[] = [];
    const sleeps: number[] = [];

    const result = await runDeviceAuthSetup({
      configDir,
      serverUrl,
      slug: "transient",
      hostname: "devbox",
      noQr: true,
      writeOutput: (chunk) => outputChunks.push(chunk),
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/v1/device-auth/start")) {
          return new Response(
            JSON.stringify({
              deviceCode: "devcode_transient_1234567890ab",
              userCode: "TRNS-2345",
              verificationUri: "https://cp.example.com/device",
              verificationUriComplete: "https://cp.example.com/device?code=TRNS-2345",
              expiresIn: 600,
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              interval: 5,
              publicKeyFingerprint: keyPair.publicKeyFingerprint,
            }),
            { status: 201, headers: { "Content-Type": "application/json" } }
          );
        }
        pollCount += 1;
        if (pollCount === 1) {
          throw new TypeError("socket hang up");
        }
        if (pollCount === 2) {
          return new Response(html503, { status: 503, headers: { "Content-Type": "text/html" } });
        }
        if (pollCount === 3) {
          return new Response(
            JSON.stringify({ error: { code: "RATE_LIMITED", message: "Slow down please" } }),
            { status: 429, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            status: "approved",
            token: "pz_recovered_token",
            actorId: "transient-builder",
            displayName: "Transient Builder",
            role: "builder_agent",
            scopes: ["tasks:read"],
            tokenPrefix: "pz_recov",
            projectId: null,
            projectKey: null,
            publicKeyFingerprint: "SHA256:fp",
            serverUrl,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    });

    expect(result.status).toBe("approved");
    expect(sleeps).toEqual([5000, 5000, 10_000, 20_000]);
    const output = outputChunks.join("");
    expect(output).toContain("Transient poll error (socket hang up); retrying in 5s...");
    expect(output).toContain("HTTP 503");
    expect(output).toContain("retrying in 10s...");
    expect(output).toContain("HTTP 429: Slow down please");
    expect(output).toContain("retrying in 20s...");
    expect(existsSync(path.join(configDir, DEFAULT_PENDING_AUTH_FILENAME))).toBe(false);
  });

  it("caps transient backoff at 30s, clamps sleep to expiresAt, clears pending file on expiry, and resets backoff on pending/slow_down", async () => {
    vi.useFakeTimers();
    const baseTime = new Date("2026-01-01T00:00:00.000Z");
    vi.setSystemTime(baseTime);

    const serverUrl = "https://cp.example.com";

    const expiryConfigDir = createTempDir();
    const expirySleeps: number[] = [];
    const expiresAt = new Date(baseTime.getTime() + 125_000).toISOString();

    await expect(
      runDeviceAuthSetup({
        configDir: expiryConfigDir,
        serverUrl,
        slug: "backoff-expiry",
        hostname: "devbox",
        noQr: true,
        writeOutput: () => {},
        sleepFn: async (ms) => {
          expirySleeps.push(ms);
          vi.advanceTimersByTime(ms);
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith("/api/v1/device-auth/start")) {
            return new Response(
              JSON.stringify({
                deviceCode: "devcode_backoff_1234567890abcd",
                userCode: "BACK-2345",
                verificationUri: "https://cp.example.com/device",
                verificationUriComplete: "https://cp.example.com/device?code=BACK-2345",
                expiresIn: 125,
                expiresAt,
                interval: 5,
                publicKeyFingerprint: "SHA256:fp",
              }),
              { status: 201, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response("upstream unavailable", { status: 503 });
        },
      })
    ).rejects.toThrow(/expired/i);

    expect(expirySleeps).toEqual([5000, 5000, 10_000, 20_000, 30_000, 30_000, 25_000]);
    expect(existsSync(path.join(expiryConfigDir, DEFAULT_PENDING_AUTH_FILENAME))).toBe(false);

    vi.setSystemTime(baseTime);
    const resetConfigDir = createTempDir();
    const resetSleeps: number[] = [];
    const responses: Array<() => Response> = [
      () => new Response("err1", { status: 503 }),
      () => new Response("err2", { status: 503 }),
      () =>
        new Response(
          JSON.stringify({ error: { code: "AUTHORIZATION_PENDING", message: "waiting" } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        ),
      () => new Response("err3", { status: 502 }),
      () =>
        new Response(JSON.stringify({ error: { code: "SLOW_DOWN", message: "slow down" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
      () => new Response("err4", { status: 502 }),
      () => new Response("err5", { status: 502 }),
      () =>
        new Response(JSON.stringify({ error: { code: "SLOW_DOWN", message: "slow down" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
      () =>
        new Response(
          JSON.stringify({
            status: "approved",
            token: "pz_reset_token",
            actorId: "reset-builder",
            displayName: "Reset Builder",
            role: "builder_agent",
            scopes: ["tasks:read"],
            tokenPrefix: "pz_reset",
            projectId: null,
            projectKey: null,
            publicKeyFingerprint: "SHA256:fp",
            serverUrl,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
    ];
    let idx = 0;

    const resetResult = await runDeviceAuthSetup({
      configDir: resetConfigDir,
      serverUrl,
      slug: "backoff-reset",
      hostname: "devbox",
      noQr: true,
      writeOutput: () => {},
      sleepFn: async (ms) => {
        resetSleeps.push(ms);
        vi.advanceTimersByTime(ms);
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/v1/device-auth/start")) {
          return new Response(
            JSON.stringify({
              deviceCode: "devcode_reset_1234567890abcdef",
              userCode: "RSET-2345",
              verificationUri: "https://cp.example.com/device",
              verificationUriComplete: "https://cp.example.com/device?code=RSET-2345",
              expiresIn: 600,
              expiresAt: new Date(baseTime.getTime() + 600_000).toISOString(),
              interval: 5,
              publicKeyFingerprint: "SHA256:fp",
            }),
            { status: 201, headers: { "Content-Type": "application/json" } }
          );
        }
        const handler = responses[idx];
        idx += 1;
        if (!handler) {
          throw new Error(`Unexpected poll call ${idx}`);
        }
        return handler();
      },
    });

    expect(resetResult.status).toBe("approved");
    expect(resetSleeps).toEqual([5000, 5000, 10_000, 5000, 5000, 10_000, 10_000, 20_000, 15_000]);
  });

  it("propagates abort errors without retrying or clearing pending session, and fails fast on non-retryable 4xx", async () => {
    const serverUrl = "https://cp.example.com";
    const keyPair = await generateDeviceKeyPair();

    const abortConfigDir = createTempDir();
    const controller = new AbortController();
    const abortError = new DOMException("The operation was aborted.", "AbortError");
    let abortPollCalls = 0;

    await expect(
      runDeviceAuthSetup({
        configDir: abortConfigDir,
        serverUrl,
        slug: "abort-case",
        hostname: "devbox",
        noQr: true,
        signal: controller.signal,
        writeOutput: () => {},
        sleepFn: async () => {},
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith("/api/v1/device-auth/start")) {
            return new Response(
              JSON.stringify({
                deviceCode: "devcode_abort_1234567890abcdef",
                userCode: "ABRT-2345",
                verificationUri: "https://cp.example.com/device",
                verificationUriComplete: "https://cp.example.com/device?code=ABRT-2345",
                expiresIn: 600,
                expiresAt: new Date(Date.now() + 600_000).toISOString(),
                interval: 5,
                publicKeyFingerprint: keyPair.publicKeyFingerprint,
              }),
              { status: 201, headers: { "Content-Type": "application/json" } }
            );
          }
          abortPollCalls += 1;
          controller.abort();
          throw abortError;
        },
      })
    ).rejects.toBe(abortError);

    expect(abortPollCalls).toBe(1);
    expect(existsSync(path.join(abortConfigDir, DEFAULT_PENDING_AUTH_FILENAME))).toBe(true);

    const invalidGrant = await pollDeviceAuthToken({
      serverUrl,
      keyPair,
      deviceCode: "devcode_4xx_1234567890abcdefgh",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { code: "INVALID_GRANT", message: "Invalid grant" } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        ),
    });
    expect(invalidGrant).toEqual({
      status: "invalid_grant",
      code: "INVALID_GRANT",
      message: "Invalid grant",
    });

    await expect(
      pollDeviceAuthToken({
        serverUrl,
        keyPair,
        deviceCode: "devcode_401_1234567890abcdefgh",
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Bad token" } }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }),
      })
    ).rejects.toThrow(/UNAUTHORIZED.*Bad token/);
  });

  it("detects version flags after boolean and inline-value flags", () => {
    const booleanFlags = [
      "--no-qr",
      "--no-wait",
      "--new-key",
      "--resume",
      "--connect",
      "--advisory",
      "--once",
      "--dry-run",
    ];
    for (const flag of booleanFlags) {
      expect(isVersionRequest([flag, "--version"])).toBe(true);
      expect(isVersionRequest([flag, "-v"])).toBe(true);
    }

    for (const inlineFlag of ["--advisory=false", "--url=https://example.com"]) {
      expect(isVersionRequest([inlineFlag, "--version"])).toBe(true);
      expect(isVersionRequest([inlineFlag, "-v"])).toBe(true);
    }
  });

  it("ignores version flags consumed by value-taking flags or following help", () => {
    for (const flag of ["--url", "--name", "--expires-in", "--unknown-flag"]) {
      expect(isVersionRequest([flag, "--version"])).toBe(false);
      expect(isVersionRequest([flag, "-v"])).toBe(false);
    }

    expect(isVersionRequest(["--help", "--version"])).toBe(false);
    expect(isVersionRequest(["-h", "-v"])).toBe(false);
    expect(isVersionRequest(["--no-qr", "--help", "--version"])).toBe(false);
    expect(isVersionRequest([])).toBe(false);
  });

  it("preserves repo, global, env, and reviewer daemon config when resolving setup --connect", () => {
    const configDir = createTempDir();
    const repoDir = createTempDir();
    const repoWorktreeDir = path.join(repoDir, "repo-wt");
    const envWorktreeDir = path.join(repoDir, "env-wt");
    const globalWorktreeDir = path.join(repoDir, "global-wt");
    const repoSkillPath = path.join(repoDir, "repo-skill.md");
    const envSkillPath = path.join(repoDir, "env-skill.md");
    const globalSkillPath = path.join(repoDir, "global-skill.md");
    const reviewerSkillPath = path.join(repoDir, "reviewer-skill.md");
    const reviewerWorktreeDir = path.join(repoDir, "reviewer-wt");

    writeFileSync(
      path.join(repoDir, ".projectz.json"),
      JSON.stringify({
        url: "https://repo.example.com",
        projectKey: "REPO",
        slug: "repo-slug",
        worktreeDir: repoWorktreeDir,
        baseBranch: "repo-main",
        model: "repo-model",
        effort: "low",
        maxConcurrency: 2,
        agentBin: "/repo/bin/agent",
        agentArgs: ["--repo-arg"],
        customCmd: "repo-cmd --run",
        skill: "repo-skill",
        skillPath: repoSkillPath,
        mcpServer: "repo-mcp",
        claimMode: "client",
        leaseTtlSeconds: 600,
        pollFallbackMs: 12_000,
        reviewer: {
          worktreeDir: reviewerWorktreeDir,
          baseBranch: "reviewer-main",
          model: "reviewer-model",
          effort: "high",
          maxConcurrency: 4,
          agentBin: "/reviewer/bin/agent",
          agentArgs: ["--reviewer-arg"],
          customCmd: "reviewer-cmd --run",
          skill: "reviewer-skill",
          skillPath: reviewerSkillPath,
          mcpServer: "reviewer-mcp",
          claimMode: "agent",
          leaseTtlSeconds: 1800,
          pollFallbackMs: 9_000,
        },
      })
    );

    writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({
        url: "https://global.example.com",
        project: "GLOBAL",
        token: "pz_global_token",
        worktreeDir: globalWorktreeDir,
        baseBranch: "global-main",
        model: "global-model",
        effort: "medium",
        maxConcurrency: 3,
        agentBin: "/global/bin/agent",
        agentArgs: ["--global-arg"],
        customCmd: "global-cmd --run",
        skill: "global-skill",
        skillPath: globalSkillPath,
        mcpServer: "global-mcp",
        claimMode: "agent",
        leaseTtlSeconds: 900,
        pollFallbackMs: 25_000,
      })
    );

    const parsedBuilder = parseWorkerSetupArgs(
      ["--connect", "--repo-dir", repoDir],
      { PROJECTZ_CONFIG_DIR: configDir },
      { cwd: repoDir }
    );
    expect(parsedBuilder.help).toBe(false);
    if (parsedBuilder.help) {
      return;
    }

    const fromRepoAndGlobal = resolveSetupConnectConfig(
      {
        setupConfig: parsedBuilder.config,
        serverUrl: "https://approved.example.com",
        project: "APPROVED",
        token: "pz_approved_token",
        slug: "approved-slug",
      },
      {
        PROJECTZ_CONFIG_DIR: configDir,
        PROJECTZ_URL: "https://env.example.com",
        PROJECTZ_PROJECT: "ENVPROJ",
        PROJECTZ_TOKEN: "pz_env_token",
      },
      { cwd: repoDir, configDir }
    );

    expect(fromRepoAndGlobal.url).toBe("https://approved.example.com");
    expect(fromRepoAndGlobal.project).toBe("APPROVED");
    expect(fromRepoAndGlobal.token).toBe("pz_approved_token");
    expect(fromRepoAndGlobal.worktreeDir).toBe(repoWorktreeDir);
    expect(fromRepoAndGlobal.baseBranch).toBe("repo-main");
    expect(fromRepoAndGlobal.model).toBe("repo-model");
    expect(fromRepoAndGlobal.effort).toBe("low");
    expect(fromRepoAndGlobal.maxConcurrency).toBe(2);
    expect(fromRepoAndGlobal.agentBin).toBe("/repo/bin/agent");
    expect(fromRepoAndGlobal.agentArgs).toEqual(["--repo-arg"]);
    expect(fromRepoAndGlobal.customCmd).toBe("repo-cmd --run");
    expect(fromRepoAndGlobal.skill).toBe("repo-skill");
    expect(fromRepoAndGlobal.skillPath).toBe(repoSkillPath);
    expect(fromRepoAndGlobal.mcpServer).toBe("repo-mcp");
    expect(fromRepoAndGlobal.claimMode).toBe("client");
    expect(fromRepoAndGlobal.leaseTtlSeconds).toBe(600);
    expect(fromRepoAndGlobal.pollFallbackMs).toBe(12_000);

    const globalOnlyRepoDir = createTempDir();
    const parsedGlobalOnly = parseWorkerSetupArgs(
      ["--connect", "--repo-dir", globalOnlyRepoDir],
      { PROJECTZ_CONFIG_DIR: configDir },
      { cwd: globalOnlyRepoDir }
    );
    expect(parsedGlobalOnly.help).toBe(false);
    if (parsedGlobalOnly.help) {
      return;
    }

    const fromGlobalOnly = resolveSetupConnectConfig(
      {
        setupConfig: parsedGlobalOnly.config,
        serverUrl: "https://approved.example.com",
        project: "APPROVED",
        token: "pz_approved_token",
      },
      { PROJECTZ_CONFIG_DIR: configDir },
      { cwd: globalOnlyRepoDir, configDir }
    );

    expect(fromGlobalOnly.worktreeDir).toBe(globalWorktreeDir);
    expect(fromGlobalOnly.baseBranch).toBe("global-main");
    expect(fromGlobalOnly.model).toBe("global-model");
    expect(fromGlobalOnly.effort).toBe("medium");
    expect(fromGlobalOnly.maxConcurrency).toBe(3);
    expect(fromGlobalOnly.agentBin).toBe("/global/bin/agent");
    expect(fromGlobalOnly.agentArgs).toEqual(["--global-arg"]);
    expect(fromGlobalOnly.customCmd).toBe("global-cmd --run");
    expect(fromGlobalOnly.skill).toBe("global-skill");
    expect(fromGlobalOnly.skillPath).toBe(globalSkillPath);
    expect(fromGlobalOnly.mcpServer).toBe("global-mcp");
    expect(fromGlobalOnly.claimMode).toBe("agent");
    expect(fromGlobalOnly.leaseTtlSeconds).toBe(900);
    expect(fromGlobalOnly.pollFallbackMs).toBe(25_000);

    const fromEnv = resolveSetupConnectConfig(
      {
        setupConfig: parsedBuilder.config,
        serverUrl: "https://approved.example.com",
        project: "APPROVED",
        token: "pz_approved_token",
      },
      {
        PROJECTZ_CONFIG_DIR: configDir,
        PROJECTZ_URL: "https://env.example.com",
        PROJECTZ_PROJECT: "ENVPROJ",
        PROJECTZ_TOKEN: "pz_env_token",
        PROJECTZ_WORKTREE_DIR: envWorktreeDir,
        PROJECTZ_BASE_BRANCH: "env-main",
        PROJECTZ_MODEL: "env-model",
        PROJECTZ_EFFORT: "high",
        PROJECTZ_CONCURRENCY: "5",
        PROJECTZ_AGENT_BIN: "/env/bin/agent",
        PROJECTZ_CUSTOM_CMD: "env-cmd --run",
        PROJECTZ_SKILL: "env-skill",
        PROJECTZ_SKILL_PATH: envSkillPath,
        PROJECTZ_MCP_SERVER: "env-mcp",
        PROJECTZ_CLAIM_MODE: "agent",
        PROJECTZ_LEASE_TTL: "1200",
        PROJECTZ_POLL_FALLBACK_MS: "5000",
      },
      { cwd: repoDir, configDir }
    );

    expect(fromEnv.url).toBe("https://approved.example.com");
    expect(fromEnv.project).toBe("APPROVED");
    expect(fromEnv.token).toBe("pz_approved_token");
    expect(fromEnv.worktreeDir).toBe(envWorktreeDir);
    expect(fromEnv.baseBranch).toBe("env-main");
    expect(fromEnv.model).toBe("env-model");
    expect(fromEnv.effort).toBe("high");
    expect(fromEnv.maxConcurrency).toBe(5);
    expect(fromEnv.agentBin).toBe("/env/bin/agent");
    expect(fromEnv.agentArgs).toEqual(["--repo-arg"]);
    expect(fromEnv.customCmd).toBe("env-cmd --run");
    expect(fromEnv.skill).toBe("env-skill");
    expect(fromEnv.skillPath).toBe(envSkillPath);
    expect(fromEnv.mcpServer).toBe("env-mcp");
    expect(fromEnv.claimMode).toBe("agent");
    expect(fromEnv.leaseTtlSeconds).toBe(1200);
    expect(fromEnv.pollFallbackMs).toBe(5000);

    const parsedReviewer = parseWorkerSetupArgs(
      ["--role", "reviewer", "--connect", "--repo-dir", repoDir],
      { PROJECTZ_CONFIG_DIR: configDir },
      { cwd: repoDir }
    );
    expect(parsedReviewer.help).toBe(false);
    if (parsedReviewer.help) {
      return;
    }

    const fromReviewer = resolveSetupConnectConfig(
      {
        setupConfig: parsedReviewer.config,
        serverUrl: "https://approved.example.com",
        project: "APPROVED",
        token: "pz_approved_token",
      },
      { PROJECTZ_CONFIG_DIR: configDir },
      { cwd: repoDir, configDir }
    );

    expect(fromReviewer.role).toBe("reviewer");
    expect(fromReviewer.worktreeDir).toBe(reviewerWorktreeDir);
    expect(fromReviewer.baseBranch).toBe("reviewer-main");
    expect(fromReviewer.model).toBe("reviewer-model");
    expect(fromReviewer.effort).toBe("high");
    expect(fromReviewer.maxConcurrency).toBe(4);
    expect(fromReviewer.agentBin).toBe("/reviewer/bin/agent");
    expect(fromReviewer.agentArgs).toEqual(["--reviewer-arg"]);
    expect(fromReviewer.customCmd).toBe("reviewer-cmd --run");
    expect(fromReviewer.skill).toBe("reviewer-skill");
    expect(fromReviewer.skillPath).toBe(reviewerSkillPath);
    expect(fromReviewer.mcpServer).toBe("reviewer-mcp");
    expect(fromReviewer.claimMode).toBe("agent");
    expect(fromReviewer.leaseTtlSeconds).toBe(1800);
    expect(fromReviewer.pollFallbackMs).toBe(9_000);
  });
});
