import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodeBase64Url } from "../../src/domain/device-auth";
import { parseWorkerSetupArgs } from "../src/config";
import {
  DEFAULT_DEVICE_KEY_FILENAME,
  DEFAULT_PENDING_AUTH_FILENAME,
  generateDeviceKeyPair,
  loadOrCreateDeviceKey,
  loadPendingDeviceAuth,
  runDeviceAuthSetup,
  saveApprovedCredentials,
  signDeviceMessage,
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

    const publicKey = await crypto.subtle.importKey(
      "spki",
      spkiCopy,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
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
});
