import { ZodError, z } from "zod";
import { HttpUrlSchema, RepoIdentifierPartSchema } from "../../../domain/schemas";
import type { VcsQueueMessage } from "../../../domain/types";
import { verifyHmacSha256Hex } from "../../crypto";
import type { ResolvedProjectVcsConfig, VcsWebhookVerifyResult } from "../../types";

const TEXT_DECODER = new TextDecoder();
const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;
const MAX_BOUNDED_TEXT_CHARS = 8_192;

const GitHubOwnerRepoSchema = z.object({
  name: RepoIdentifierPartSchema,
  owner: z.object({
    login: RepoIdentifierPartSchema,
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
    html_url: HttpUrlSchema,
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
        type: z.string().nullable().optional(),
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
        type: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
  repository: GitHubOwnerRepoSchema,
  installation: GitHubInstallationSchema,
});

const StatusWebhookPayloadSchema = z.object({
  sha: z.string().min(1),
  state: z.enum(["pending", "success", "failure", "error"]),
  context: z.string().min(1).optional(),
  target_url: z.string().nullable().optional(),
  repository: GitHubOwnerRepoSchema,
});

const GenericJsonObjectSchema = z.record(z.string(), z.unknown());

function boundText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value.length > MAX_BOUNDED_TEXT_CHARS
    ? value.slice(0, MAX_BOUNDED_TEXT_CHARS)
    : value;
}

function parseWebhookQueueMessage(opts: {
  projectId: string;
  eventType: string;
  deliveryId: string;
  rawPayload: unknown;
}): VcsQueueMessage | null {
  switch (opts.eventType) {
    case "pull_request": {
      const parsed = PullRequestWebhookPayloadSchema.parse(opts.rawPayload);
      const merged = Boolean(parsed.pull_request.merged);
      const prState: "open" | "closed" | "merged" =
        parsed.action === "closed" && merged
          ? "merged"
          : parsed.pull_request.state === "closed" || parsed.action === "closed"
            ? "closed"
            : "open";
      return {
        kind: "pull_request_event",
        projectId: opts.projectId,
        provider: "github",
        deliveryId: opts.deliveryId,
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
      const parsed = CheckRunWebhookPayloadSchema.parse(opts.rawPayload);
      return {
        kind: "check_run_event",
        projectId: opts.projectId,
        provider: "github",
        deliveryId: opts.deliveryId,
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
      const parsed = CheckSuiteWebhookPayloadSchema.parse(opts.rawPayload);
      return {
        kind: "check_suite_event",
        projectId: opts.projectId,
        provider: "github",
        deliveryId: opts.deliveryId,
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
      const parsed = PullRequestReviewWebhookPayloadSchema.parse(opts.rawPayload);
      const authorLogin = parsed.review.user?.login ?? "unknown";
      return {
        kind: "pull_request_review_event",
        projectId: opts.projectId,
        provider: "github",
        deliveryId: opts.deliveryId,
        installationId: parsed.installation?.id ?? 0,
        owner: parsed.repository.owner.login,
        repo: parsed.repository.name,
        prNumber: parsed.pull_request.number,
        action: parsed.action,
        reviewState: parsed.review.state.toLowerCase(),
        authorLogin,
        authorIsBot: parsed.review.user?.type === "Bot" || authorLogin.endsWith("[bot]"),
        body: boundText(parsed.review.body) ?? "",
        submittedAt: parsed.review.submitted_at ?? new Date().toISOString(),
      };
    }

    case "issue_comment": {
      const parsed = IssueCommentWebhookPayloadSchema.parse(opts.rawPayload);
      if (!parsed.issue.pull_request) {
        return null;
      }
      const authorLogin = parsed.comment.user?.login ?? "unknown";
      return {
        kind: "issue_comment_event",
        projectId: opts.projectId,
        provider: "github",
        deliveryId: opts.deliveryId,
        installationId: parsed.installation?.id ?? 0,
        owner: parsed.repository.owner.login,
        repo: parsed.repository.name,
        prNumber: parsed.issue.number,
        authorLogin,
        authorIsBot: parsed.comment.user?.type === "Bot" || authorLogin.endsWith("[bot]"),
        body: boundText(parsed.comment.body) ?? "",
        createdAt: parsed.comment.created_at,
      };
    }

    case "status": {
      const parsed = StatusWebhookPayloadSchema.parse(opts.rawPayload);
      const isPending = parsed.state === "pending";
      return {
        kind: "check_run_event",
        projectId: opts.projectId,
        provider: "github",
        deliveryId: opts.deliveryId,
        installationId: 0,
        owner: parsed.repository.owner.login,
        repo: parsed.repository.name,
        action: isPending ? "in_progress" : "completed",
        headSha: parsed.sha,
        conclusion: parsed.state === "success" ? "success" : isPending ? null : "failure",
        status: isPending ? "in_progress" : "completed",
        checkName: parsed.context ?? "status",
        detailsUrl: parsed.target_url ?? null,
      };
    }

    default: {
      GenericJsonObjectSchema.parse(opts.rawPayload);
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

  return verifyHmacSha256Hex(rawBody, hexDigest, secret);
}

/** Verifies a GitHub webhook signature and parses supported events into a normalized queue message. */
export async function verifyAndParseGitHubWebhook(opts: {
  request: Request;
  rawBody: ArrayBuffer;
  projectId: string;
  integration: Extract<ResolvedProjectVcsConfig, { provider: "github" }>;
}): Promise<VcsWebhookVerifyResult> {
  const webhookSecret = opts.integration.secrets.webhookSecret?.trim();
  if (!webhookSecret) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Webhook secret is not configured for this project",
    };
  }

  const signatureHeader = opts.request.headers.get("X-Hub-Signature-256");
  const validSignature = await verifyGitHubSignature(opts.rawBody, signatureHeader, webhookSecret);
  if (!validSignature) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Invalid webhook signature",
    };
  }

  const deliveryId = opts.request.headers.get("X-GitHub-Delivery")?.trim();
  const eventType = opts.request.headers.get("X-GitHub-Event")?.trim();
  if (!deliveryId || !eventType) {
    return {
      ok: false,
      status: 400,
      code: "BAD_REQUEST",
      message: "Missing X-GitHub-Delivery or X-GitHub-Event header",
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(TEXT_DECODER.decode(opts.rawBody));
  } catch {
    return {
      ok: false,
      status: 400,
      code: "BAD_REQUEST",
      message: "Webhook body must be valid JSON",
    };
  }

  try {
    const message = parseWebhookQueueMessage({
      projectId: opts.projectId,
      eventType,
      deliveryId,
      rawPayload: parsedJson,
    });
    return {
      ok: true,
      deliveryId,
      eventType,
      message,
    };
  } catch (error) {
    if (error instanceof ZodError) {
      return {
        ok: false,
        status: 400,
        code: "BAD_REQUEST",
        message: "Webhook payload validation failed",
        issues: error.issues,
      };
    }
    throw error;
  }
}
