import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/api/routes";
import { DomainError } from "../src/lib/errors";
import * as http from "../src/lib/http";
import * as artifacts from "../src/services/artifacts";
import * as vcsRegistry from "../src/vcs/registry";
import { upsertProjectVcsSettings } from "../src/vcs/settings";
import { MAX_WEBHOOK_BYTES } from "../src/vcs/webhook";
import { applyTestMigrations, parseJsonResponse, seedActor, seedProject } from "./helpers";

const TEXT_ENCODER = new TextEncoder();

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

const AcceptedWebhookSchema = z.object({
  ok: z.literal(true),
  accepted: z.literal(true),
  deliveryId: z.string(),
});

function makeTrackingStream(
  chunks: Uint8Array[],
  onCancel?: () => void | Promise<void>
): {
  stream: ReadableStream<Uint8Array>;
  getPullCount: () => number;
  getCancelled: () => boolean;
} {
  let index = 0;
  let pullCount = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pullCount += 1;
        const chunk = chunks[index];
        index += 1;
        if (!chunk) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
        return onCancel?.();
      },
    },
    { highWaterMark: 0 }
  );
  return {
    stream,
    getPullCount: () => pullCount,
    getCancelled: () => cancelled,
  };
}

function createFakeQueue(): {
  queue: Queue;
  sent: unknown[];
} {
  const sent: unknown[] = [];
  const queue: Queue = {
    async metrics() {
      return {
        backlogCount: sent.length,
        backlogBytes: 0,
      };
    },
    async send(message) {
      sent.push(message);
      return {
        metadata: {
          metrics: {
            backlogCount: sent.length,
            backlogBytes: 0,
          },
        },
      };
    },
    async sendBatch(messages) {
      for (const item of messages) {
        sent.push(item.body);
      }
      return {
        metadata: {
          metrics: {
            backlogCount: sent.length,
            backlogBytes: 0,
          },
        },
      };
    },
  };
  return { queue, sent };
}

async function computeGitHubSignature(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, TEXT_ENCODER.encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

async function setupGitHubProject(projectKey: string, webhookSecret = "whsec_limit_test") {
  const project = await seedProject({ key: projectKey });
  await upsertProjectVcsSettings(env, project.id, {
    provider: "github",
    enabled: true,
    secrets: { webhookSecret },
  });
  return { project, webhookSecret };
}

function makePullRequestPayload(exactBytes?: number): string {
  const base = JSON.stringify({
    action: "opened",
    pull_request: {
      number: 14,
      state: "open",
      merged: false,
      html_url: "https://github.com/acme/repo/pull/14",
      body: "Implements Work-Item: WL-14",
      head: { sha: "deadbeef14", ref: "work/wl-14" },
    },
    repository: {
      name: "repo",
      owner: { login: "acme" },
    },
    installation: { id: 101 },
  });
  if (exactBytes === undefined) {
    return base;
  }
  const baseLength = TEXT_ENCODER.encode(base).byteLength;
  return base + " ".repeat(exactBytes - baseLength);
}

describe("HTTP byte limit helpers", () => {
  it("exports MAX_WEBHOOK_BYTES as 5 MiB", () => {
    expect(MAX_WEBHOOK_BYTES).toBe(5 * 1024 * 1024);
  });

  it("re-exports readStreamWithByteLimit from artifacts with identical reference", () => {
    expect(artifacts.readStreamWithByteLimit).toBe(http.readStreamWithByteLimit);
  });

  it("parses Content-Length headers accurately and saturates safe-integer overflow", () => {
    expect(http.parseContentLength(null)).toBeNull();
    expect(http.parseContentLength(undefined)).toBeNull();
    expect(http.parseContentLength("")).toBeNull();
    expect(http.parseContentLength("  12345  ")).toBe(12345);
    expect(http.parseContentLength("abc")).toBeNull();
    expect(http.parseContentLength("-10")).toBeNull();
    expect(http.parseContentLength("12.3")).toBeNull();
    expect(http.parseContentLength("99999999999999999999999999")).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([
    { label: undefined, expectedPrefix: "Request payload exceeds 4 byte limit" },
    { label: "Webhook payload", expectedPrefix: "Webhook payload exceeds 4 byte limit" },
    { label: "Media payload", expectedPrefix: "Media payload exceeds 4 byte limit" },
  ])("formats PAYLOAD_TOO_LARGE message with label $label", async ({ label, expectedPrefix }) => {
    const { stream } = makeTrackingStream([new Uint8Array(5)]);
    let caught: unknown;
    try {
      await http.readStreamWithByteLimit(stream, 4, label);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DomainError);
    if (caught instanceof DomainError) {
      expect(caught.code).toBe("PAYLOAD_TOO_LARGE");
      expect(caught.statusCode).toBe(413);
      expect(caught.detailMessage).toBe(expectedPrefix);
    }
  });
});

describe("VCS webhook body size limit", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects oversized Content-Length before querying DB or reading body", async () => {
    const { project } = await setupGitHubProject("WL1");
    const { stream, getPullCount } = makeTrackingStream([new Uint8Array([123, 125])]);
    const prepareSpy = vi.spyOn(env.DB, "prepare");

    const request = new Request(`https://example.com/webhooks/projects/${project.id}/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(MAX_WEBHOOK_BYTES + 1),
      },
      body: stream,
    });

    const res = await createApp().fetch(request, env, createExecutionContext());
    expect(res.status).toBe(413);
    const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
    expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(body.error.message).toContain("Webhook payload");
    expect(body.error.message).not.toContain("Media payload");
    expect(getPullCount()).toBe(0);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it("rejects overflowing all-digit Content-Length before querying DB or reading body", async () => {
    const { project } = await setupGitHubProject("WL2");
    const { stream, getPullCount } = makeTrackingStream([new Uint8Array([123, 125])]);
    const prepareSpy = vi.spyOn(env.DB, "prepare");

    const request = new Request(`https://example.com/webhooks/projects/${project.id}/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "99999999999999999999999999",
      },
      body: stream,
    });

    const res = await createApp().fetch(request, env, createExecutionContext());
    expect(res.status).toBe(413);
    const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
    expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(body.error.message).toContain("Webhook payload");
    expect(getPullCount()).toBe(0);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it("returns 404 before size check, DB lookup, or body read for unknown provider", async () => {
    const { project } = await setupGitHubProject("WL3");
    const { stream, getPullCount } = makeTrackingStream([new Uint8Array([123, 125])]);
    const prepareSpy = vi.spyOn(env.DB, "prepare");

    const request = new Request(`https://example.com/webhooks/projects/${project.id}/unknownvcs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(MAX_WEBHOOK_BYTES + 1),
      },
      body: stream,
    });

    const res = await createApp().fetch(request, env, createExecutionContext());
    expect(res.status).toBe(404);
    const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
    expect(body.error.code).toBe("NOT_FOUND");
    expect(getPullCount()).toBe(0);
    expect(prepareSpy).not.toHaveBeenCalled();
  });

  it("returns 404 before reading body for disabled, none, and mismatched integrations", async () => {
    const disabledProject = await seedProject({ key: "WL4A" });
    await upsertProjectVcsSettings(env, disabledProject.id, {
      provider: "github",
      enabled: false,
      secrets: { webhookSecret: "whsec_disabled" },
    });

    const noneProject = await seedProject({ key: "WL4B" });
    await upsertProjectVcsSettings(env, noneProject.id, {
      provider: "none",
    });

    const gitlabProject = await seedProject({ key: "WL4C" });
    await upsertProjectVcsSettings(env, gitlabProject.id, {
      provider: "gitlab",
      enabled: true,
      secrets: { webhookSecret: "whsec_gitlab" },
    });

    for (const target of [
      { id: disabledProject.id, provider: "github" },
      { id: noneProject.id, provider: "github" },
      { id: gitlabProject.id, provider: "github" },
    ]) {
      const { stream, getPullCount } = makeTrackingStream([new Uint8Array([123, 125])]);
      const res = await createApp().fetch(
        new Request(`https://example.com/webhooks/projects/${target.id}/${target.provider}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: stream,
        }),
        env,
        createExecutionContext()
      );
      expect(res.status).toBe(404);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("NOT_FOUND");
      expect(body.error.message).toBe(
        `VCS provider '${target.provider}' is not enabled for project '${target.id}'`
      );
      expect(getPullCount()).toBe(0);
    }
  });

  it("cancels chunked body exceeding limit without pulling trailing chunks or verifying signature", async () => {
    const { project } = await setupGitHubProject("WL5");
    const chunkSize = 2 * 1024 * 1024;
    const { stream, getPullCount, getCancelled } = makeTrackingStream([
      new Uint8Array(chunkSize),
      new Uint8Array(chunkSize),
      new Uint8Array(chunkSize),
      new Uint8Array(chunkSize),
    ]);
    const verifySpy = vi.spyOn(vcsRegistry, "verifyVcsWebhook");

    const request = new Request(`https://example.com/webhooks/projects/${project.id}/github`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
    });
    expect(request.headers.get("Content-Length")).toBeNull();

    const res = await createApp().fetch(request, env, createExecutionContext());
    expect(res.status).toBe(413);
    const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
    expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(body.error.message).toContain("Webhook payload");
    expect(getCancelled()).toBe(true);
    expect(getPullCount()).toBe(3);
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it("cancels understated Content-Length body without pulling trailing chunks or verifying signature", async () => {
    const { project } = await setupGitHubProject("WL6");
    const { stream, getPullCount, getCancelled } = makeTrackingStream([
      new Uint8Array(MAX_WEBHOOK_BYTES),
      new Uint8Array(1),
      new Uint8Array(1024),
    ]);
    const verifySpy = vi.spyOn(vcsRegistry, "verifyVcsWebhook");

    const request = new Request(`https://example.com/webhooks/projects/${project.id}/github`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "100",
      },
      body: stream,
    });

    const res = await createApp().fetch(request, env, createExecutionContext());
    expect(res.status).toBe(413);
    const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
    expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(body.error.message).toContain("Webhook payload");
    expect(getCancelled()).toBe(true);
    expect(getPullCount()).toBe(2);
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it.each(["abc", "-10"])(
    "falls back to streaming cap for invalid Content-Length '%s'",
    async (invalidContentLength) => {
      const { project } = await setupGitHubProject(
        invalidContentLength === "abc" ? "WL7A" : "WL7B"
      );
      const { stream, getCancelled } = makeTrackingStream([
        new Uint8Array(MAX_WEBHOOK_BYTES),
        new Uint8Array(1),
      ]);

      const request = new Request(`https://example.com/webhooks/projects/${project.id}/github`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": invalidContentLength,
        },
        body: stream,
      });

      const res = await createApp().fetch(request, env, createExecutionContext());
      expect(res.status).toBe(413);
      const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
      expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
      expect(body.error.message).toContain("Webhook payload");
      expect(getCancelled()).toBe(true);
    }
  );

  it("accepts a signed webhook payload at exact 5 MiB limit", async () => {
    const { project, webhookSecret } = await setupGitHubProject("WL8");
    const payload = makePullRequestPayload(MAX_WEBHOOK_BYTES);
    expect(TEXT_ENCODER.encode(payload).byteLength).toBe(MAX_WEBHOOK_BYTES);
    const signature = await computeGitHubSignature(webhookSecret, payload);
    const { queue, sent } = createFakeQueue();
    const testEnv: Env = { ...env, VCS_EVENTS_QUEUE: queue };

    const res = await createApp().fetch(
      new Request(`https://example.com/webhooks/projects/${project.id}/github`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(MAX_WEBHOOK_BYTES),
          "X-Hub-Signature-256": signature,
          "X-GitHub-Delivery": "deliv-exact-5mib",
          "X-GitHub-Event": "pull_request",
        },
        body: payload,
      }),
      testEnv,
      createExecutionContext()
    );

    expect(res.status).toBe(202);
    const body = await parseJsonResponse(res, AcceptedWebhookSchema);
    expect(body.deliveryId).toBe("deliv-exact-5mib");
    expect(sent).toHaveLength(1);
  });

  it("retains 'Media payload exceeds' message for oversized streamed media uploads", async () => {
    const project = await seedProject({ key: "WL9" });
    const builder = await seedActor({
      id: "wl9-builder",
      displayName: "Media Label Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:create", "tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const workItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Media label regression check",
      specMarkdown: "Preserve Media payload error message",
      acceptanceCriteria: ["413 error message starts with Media payload"],
      createdBy: builder.actor.id,
    });

    const header = new Uint8Array(2 * 1024 * 1024);
    header.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    const { stream } = makeTrackingStream([
      header,
      new Uint8Array(2 * 1024 * 1024),
      new Uint8Array(2 * 1024 * 1024),
    ]);

    const res = await createApp().fetch(
      new Request(`https://example.com/api/v1/work-items/${workItem.id}/media?label=label-check`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${builder.token}`,
          "Content-Type": "image/png",
        },
        body: stream,
      }),
      env,
      createExecutionContext()
    );

    expect(res.status).toBe(413);
    const body = await parseJsonResponse(res, ErrorEnvelopeSchema);
    expect(body.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(body.error.message).toBe(
      `Media payload exceeds ${artifacts.MAX_MEDIA_BYTES} byte limit`
    );
  });
});
