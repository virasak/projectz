import { ZodError, z } from "zod";
import type { GitHubQueueMessage } from "../domain/types";
import { logError, logInfo } from "../lib/logger";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;
const MAX_BOUNDED_TEXT_CHARS = 8_192;

const GitHubOwnerRepoSchema = z.object({
  name: z.string().min(1),
  owner: z.object({
    login: z.string().min(1),
  }),
});

const GitHubInstallationSchema = z
  .object({
    id: z.number().int().nonnegative(),
  })
  .optional();

const PullRequestWebhookPayloadSchema = z.object({
  action: z.string().min(1),
  pull_request: z.object({
    number: z.number().int().positive(),
    state: z.string().min(1),
    merged: z.boolean().nullable().optional(),
    merged_at: z.string().nullable().optional(),
    html_url: z.string().min(1),
    body: z.string().nullable().optional(),
    head: z.object({
      sha: z.string().min(1),
      ref: z.string().min(1),
    }),
  }),
  repository: GitHubOwnerRepoSchema,
  installation: GitHubInstallationSchema,
});

const CheckRunWebhookPayloadSchema = z.object({
  action: z.string().min(1),
  check_run: z.object({
    name: z.string().min(1),
    status: z.string().min(1),
    conclusion: z.string().nullable(),
    head_sha: z.string().min(1),
    html_url: z.string().nullable().optional(),
    details_url: z.string().nullable().optional(),
    pull_requests: z
      .array(
        z.object({
          number: z.number().int().positive(),
        })
      )
      .optional(),
  }),
  repository: GitHubOwnerRepoSchema,
  installation: GitHubInstallationSchema,
});

const CheckSuiteWebhookPayloadSchema = z.object({
  action: z.string().min(1),
  check_suite: z.object({
    status: z.string().min(1),
    conclusion: z.string().nullable(),
    head_sha: z.string().min(1),
    pull_requests: z
      .array(
        z.object({
          number: z.number().int().positive(),
        })
      )
      .optional(),
    app: z
      .object({
        name: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
  repository: GitHubOwnerRepoSchema,
  installation: GitHubInstallationSchema,
});

const PullRequestReviewWebhookPayloadSchema = z.object({
  action: z.string().min(1),
  review: z.object({
    state: z.string().min(1),
    body: z.string().nullable().optional(),
    submitted_at: z.string().nullable().optional(),
    user: z
      .object({
        login: z.string().min(1),
      })
      .nullable()
      .optional(),
  }),
  pull_request: z.object({
    number: z.number().int().positive(),
  }),
  repository: GitHubOwnerRepoSchema,
  installation: GitHubInstallationSchema,
});

const IssueCommentWebhookPayloadSchema = z.object({
  action: z.string().min(1),
  issue: z.object({
    number: z.number().int().positive(),
    pull_request: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
  comment: z.object({
    body: z.string(),
    created_at: z.string().min(1),
    user: z
      .object({
        login: z.string().min(1),
      })
      .nullable()
      .optional(),
  }),
  repository: GitHubOwnerRepoSchema,
  installation: GitHubInstallationSchema,
});

const GenericJsonObjectSchema = z.record(z.string(), z.unknown());

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function boundText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value.length > MAX_BOUNDED_TEXT_CHARS
    ? value.slice(0, MAX_BOUNDED_TEXT_CHARS)
    : value;
}

function parseWebhookQueueMessage(
  eventType: string,
  deliveryId: string,
  rawPayload: unknown
): GitHubQueueMessage | null {
  switch (eventType) {
    case "pull_request": {
      const parsed = PullRequestWebhookPayloadSchema.parse(rawPayload);
      const merged = Boolean(parsed.pull_request.merged);
      const prState: "open" | "closed" | "merged" =
        parsed.action === "closed" && merged
          ? "merged"
          : parsed.pull_request.state === "closed" || parsed.action === "closed"
            ? "closed"
            : "open";
      return {
        kind: "pull_request_event",
        deliveryId,
        installationId: parsed.installation?.id ?? 0,
        owner: parsed.repository.owner.login,
        repo: parsed.repository.name,
        prNumber: parsed.pull_request.number,
        action: parsed.action,
        merged,
        mergedAt: parsed.pull_request.merged_at ?? null,
        headSha: parsed.pull_request.head.sha,
        branchName: parsed.pull_request.head.ref,
        prUrl: parsed.pull_request.html_url,
        prState,
        prBody: boundText(parsed.pull_request.body),
      };
    }

    case "check_run": {
      const parsed = CheckRunWebhookPayloadSchema.parse(rawPayload);
      return {
        kind: "check_run_event",
        deliveryId,
        installationId: parsed.installation?.id ?? 0,
        owner: parsed.repository.owner.login,
        repo: parsed.repository.name,
        action: parsed.action,
        headSha: parsed.check_run.head_sha,
        conclusion: parsed.check_run.conclusion,
        status: parsed.check_run.status,
        prNumbers: parsed.check_run.pull_requests?.map((pr) => pr.number),
        checkName: parsed.check_run.name,
        detailsUrl: parsed.check_run.details_url ?? parsed.check_run.html_url ?? null,
      };
    }

    case "check_suite": {
      const parsed = CheckSuiteWebhookPayloadSchema.parse(rawPayload);
      return {
        kind: "check_suite_event",
        deliveryId,
        installationId: parsed.installation?.id ?? 0,
        owner: parsed.repository.owner.login,
        repo: parsed.repository.name,
        action: parsed.action,
        headSha: parsed.check_suite.head_sha,
        conclusion: parsed.check_suite.conclusion,
        status: parsed.check_suite.status,
        prNumbers: parsed.check_suite.pull_requests?.map((pr) => pr.number),
        appName: parsed.check_suite.app?.name ?? null,
      };
    }

    case "pull_request_review": {
      const parsed = PullRequestReviewWebhookPayloadSchema.parse(rawPayload);
      return {
        kind: "pull_request_review_event",
        deliveryId,
        installationId: parsed.installation?.id ?? 0,
        owner: parsed.repository.owner.login,
        repo: parsed.repository.name,
        prNumber: parsed.pull_request.number,
        action: parsed.action,
        reviewState: parsed.review.state.toLowerCase(),
        authorLogin: parsed.review.user?.login ?? "unknown",
        body: boundText(parsed.review.body) ?? "",
        submittedAt: parsed.review.submitted_at ?? new Date().toISOString(),
      };
    }

    case "issue_comment": {
      const parsed = IssueCommentWebhookPayloadSchema.parse(rawPayload);
      if (!parsed.issue.pull_request) {
        return null;
      }
      return {
        kind: "issue_comment_event",
        deliveryId,
        installationId: parsed.installation?.id ?? 0,
        owner: parsed.repository.owner.login,
        repo: parsed.repository.name,
        prNumber: parsed.issue.number,
        authorLogin: parsed.comment.user?.login ?? "unknown",
        body: boundText(parsed.comment.body) ?? "",
        createdAt: parsed.comment.created_at,
      };
    }

    default: {
      GenericJsonObjectSchema.parse(rawPayload);
      return null;
    }
  }
}

/** Verifies GitHub's `X-Hub-Signature-256` HMAC-SHA256 digest against the raw request buffer. */
export async function verifyGitHubSignature(
  rawBody: ArrayBuffer,
  signatureHeader: string | null,
  secret: string
): Promise<boolean> {
  if (!secret || !signatureHeader) {
    return false;
  }

  const match = SIGNATURE_RE.exec(signatureHeader.trim());
  const hexDigest = match?.[1];
  if (!hexDigest) {
    return false;
  }

  const signatureBytes = hexToBytes(hexDigest);
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  return crypto.subtle.verify("HMAC", key, signatureBytes, rawBody);
}

/** Handles `POST /webhooks/github`: signature check, Zod boundary parse, D1 dedup, and queue publish. */
export async function handleGitHubWebhook(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.arrayBuffer();
  const webhookSecret = env.GITHUB_WEBHOOK_SECRET?.trim();
  const signatureHeader = request.headers.get("X-Hub-Signature-256");

  if (!webhookSecret) {
    return jsonResponse(
      { error: { code: "UNAUTHORIZED", message: "Webhook secret is not configured" } },
      401
    );
  }

  const validSignature = await verifyGitHubSignature(rawBody, signatureHeader, webhookSecret);
  if (!validSignature) {
    return jsonResponse(
      { error: { code: "UNAUTHORIZED", message: "Invalid webhook signature" } },
      401
    );
  }

  const deliveryId = request.headers.get("X-GitHub-Delivery")?.trim();
  const eventType = request.headers.get("X-GitHub-Event")?.trim();
  if (!deliveryId || !eventType) {
    return jsonResponse(
      {
        error: {
          code: "BAD_REQUEST",
          message: "Missing X-GitHub-Delivery or X-GitHub-Event header",
        },
      },
      400
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(TEXT_DECODER.decode(rawBody));
  } catch {
    return jsonResponse(
      { error: { code: "BAD_REQUEST", message: "Webhook body must be valid JSON" } },
      400
    );
  }

  let queueMessage: GitHubQueueMessage | null;
  try {
    queueMessage = parseWebhookQueueMessage(eventType, deliveryId, parsedJson);
  } catch (error) {
    if (error instanceof ZodError) {
      return jsonResponse(
        {
          error: {
            code: "BAD_REQUEST",
            message: "Webhook payload validation failed",
            issues: error.issues,
          },
        },
        400
      );
    }
    throw error;
  }

  const receivedAt = new Date().toISOString();
  const insertResult = await env.DB.prepare(
    "INSERT OR IGNORE INTO github_webhook_deliveries (delivery_id, event_type, received_at) VALUES (?, ?, ?)"
  )
    .bind(deliveryId, eventType, receivedAt)
    .run();

  if ((insertResult.meta.changes ?? 0) === 0) {
    logInfo("github_webhook_duplicate", { deliveryId, eventType });
    return jsonResponse({ ok: true, duplicate: true }, 200);
  }

  if (!queueMessage) {
    logInfo("github_webhook_ignored", { deliveryId, eventType });
    return jsonResponse({ ok: true, accepted: false, ignored: true, deliveryId }, 200);
  }

  try {
    await env.GITHUB_EVENTS_QUEUE.send(queueMessage);
  } catch (error) {
    await env.DB.prepare("DELETE FROM github_webhook_deliveries WHERE delivery_id = ?")
      .bind(deliveryId)
      .run();
    logError("github_webhook_enqueue_failed", { deliveryId, eventType, error });
    throw error;
  }

  logInfo("github_webhook_accepted", {
    deliveryId,
    eventType,
    kind: queueMessage.kind,
  });

  return jsonResponse({ ok: true, accepted: true, deliveryId }, 202);
}
