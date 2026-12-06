import { ZodError, z } from "zod";
import { HttpUrlSchema, RepoIdentifierPartSchema } from "../../../domain/schemas";
import type { VcsQueueMessage } from "../../../domain/types";
import { verifyHmacSha256Hex } from "../../crypto";
import type { ResolvedProjectVcsConfig, VcsWebhookVerifyResult } from "../../types";

const TEXT_DECODER = new TextDecoder();
const HUB_SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;
const MAX_BOUNDED_TEXT_CHARS = 8_192;

const GiteaUserSchema = z.object({
  login: z.string().optional(),
  username: z.string().optional(),
  type: z.string().optional(),
});

const GiteaRepositorySchema = z.object({
  name: RepoIdentifierPartSchema,
  owner: z.object({
    login: z.string().optional(),
    username: z.string().optional(),
  }),
});

const GiteaPullRequestPayloadSchema = z.object({
  action: z.string().min(1),
  pull_request: z.object({
    number: z.number().int().positive(),
    state: z.string().min(1),
    merged: z.boolean().nullable().optional(),
    merged_at: z.string().nullable().optional(),
    html_url: z.string().optional(),
    url: z.string().optional(),
    body: z.string().nullable().optional(),
    head: z.object({
      sha: z.string().min(1),
      ref: z.string().min(1),
    }),
  }),
  repository: GiteaRepositorySchema,
});

const GiteaPullRequestReviewPayloadSchema = z.object({
  pull_request: z.object({
    number: z.number().int().positive(),
  }),
  review: z
    .object({
      content: z.string().nullable().optional(),
      submitted_at: z.string().nullable().optional(),
      created_at: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  sender: GiteaUserSchema.nullable().optional(),
  repository: GiteaRepositorySchema,
});

const GiteaIssueCommentPayloadSchema = z.object({
  is_pull: z.boolean().optional(),
  issue: z.object({
    number: z.number().int().positive(),
    pull_request: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
  comment: z.object({
    body: z.string(),
    created_at: z.string().nullable().optional(),
    user: GiteaUserSchema.nullable().optional(),
  }),
  repository: GiteaRepositorySchema,
});

const GiteaStatusPayloadSchema = z.object({
  sha: z.string().min(1),
  state: z.enum(["pending", "success", "failure", "error"]),
  context: z.string().optional(),
  target_url: z.string().nullable().optional(),
  repository: GiteaRepositorySchema,
});

const GenericJsonObjectSchema = z.record(z.string(), z.unknown());

const REVIEW_STATE_BY_EVENT: Record<string, "approved" | "changes_requested" | "commented"> = {
  pull_request_approved: "approved",
  pull_request_rejected: "changes_requested",
  pull_request_comment: "commented",
};

function boundText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value.length > MAX_BOUNDED_TEXT_CHARS
    ? value.slice(0, MAX_BOUNDED_TEXT_CHARS)
    : value;
}

function getFirstHeader(headers: Headers, names: readonly string[]): string | null {
  for (const name of names) {
    const value = headers.get(name)?.trim();
    if (value) {
      return value;
    }
  }
  return null;
}

function extractUserIdentity(user: z.infer<typeof GiteaUserSchema> | null | undefined): {
  login: string;
  isBot: boolean;
} {
  const login = user?.login?.trim() || user?.username?.trim() || "unknown";
  const isBot = user?.type === "Bot" || login.endsWith("[bot]");
  return { login, isBot };
}

function parseRepositoryOwner(owner: { login?: string; username?: string }): string {
  const rawOwner = owner.login?.trim() || owner.username?.trim() || "";
  return RepoIdentifierPartSchema.parse(rawOwner);
}

async function verifyGiteaSignature(
  provider: "gitea" | "forgejo",
  headers: Headers,
  rawBody: ArrayBuffer,
  secret: string
): Promise<boolean> {
  const orderedHeaders =
    provider === "forgejo"
      ? (["X-Forgejo-Signature", "X-Gitea-Signature", "X-Hub-Signature-256"] as const)
      : (["X-Gitea-Signature", "X-Forgejo-Signature", "X-Hub-Signature-256"] as const);

  for (const headerName of orderedHeaders) {
    const rawHeader = headers.get(headerName)?.trim();
    if (!rawHeader) {
      continue;
    }
    const hexDigest =
      headerName === "X-Hub-Signature-256"
        ? (HUB_SIGNATURE_RE.exec(rawHeader)?.[1] ?? "")
        : rawHeader;
    return verifyHmacSha256Hex(rawBody, hexDigest, secret);
  }

  return false;
}

function parseWebhookQueueMessage(opts: {
  provider: "gitea" | "forgejo";
  projectId: string;
  eventType: string;
  deliveryId: string;
  rawPayload: unknown;
}): VcsQueueMessage | null {
  switch (opts.eventType) {
    case "pull_request": {
      const parsed = GiteaPullRequestPayloadSchema.parse(opts.rawPayload);
      const owner = parseRepositoryOwner(parsed.repository.owner);
      const action = parsed.action === "synchronized" ? "synchronize" : parsed.action;
      const merged = Boolean(parsed.pull_request.merged);
      const prState: "open" | "closed" | "merged" =
        action === "closed" && merged
          ? "merged"
          : parsed.pull_request.state === "closed" || action === "closed"
            ? "closed"
            : "open";
      const prUrl = HttpUrlSchema.parse(parsed.pull_request.html_url ?? parsed.pull_request.url);

      return {
        kind: "pull_request_event",
        projectId: opts.projectId,
        provider: opts.provider,
        deliveryId: opts.deliveryId,
        installationId: 0,
        owner,
        repo: parsed.repository.name,
        prNumber: parsed.pull_request.number,
        action,
        merged,
        mergedAt: parsed.pull_request.merged_at ?? null,
        headSha: parsed.pull_request.head.sha,
        branchName: parsed.pull_request.head.ref,
        prUrl,
        prState,
        prBody: boundText(parsed.pull_request.body),
      };
    }

    case "pull_request_approved":
    case "pull_request_rejected":
    case "pull_request_comment": {
      const parsed = GiteaPullRequestReviewPayloadSchema.parse(opts.rawPayload);
      const owner = parseRepositoryOwner(parsed.repository.owner);
      const { login: authorLogin, isBot: authorIsBot } = extractUserIdentity(parsed.sender);
      const reviewState = REVIEW_STATE_BY_EVENT[opts.eventType] ?? "commented";

      return {
        kind: "pull_request_review_event",
        projectId: opts.projectId,
        provider: opts.provider,
        deliveryId: opts.deliveryId,
        installationId: 0,
        owner,
        repo: parsed.repository.name,
        prNumber: parsed.pull_request.number,
        action: "submitted",
        reviewState,
        authorLogin,
        authorIsBot,
        body: boundText(parsed.review?.content) ?? "",
        submittedAt:
          parsed.review?.submitted_at?.trim() ||
          parsed.review?.created_at?.trim() ||
          new Date().toISOString(),
      };
    }

    case "issue_comment": {
      const parsed = GiteaIssueCommentPayloadSchema.parse(opts.rawPayload);
      if (parsed.is_pull !== true && !parsed.issue.pull_request) {
        return null;
      }
      const owner = parseRepositoryOwner(parsed.repository.owner);
      const { login: authorLogin, isBot: authorIsBot } = extractUserIdentity(parsed.comment.user);

      return {
        kind: "issue_comment_event",
        projectId: opts.projectId,
        provider: opts.provider,
        deliveryId: opts.deliveryId,
        installationId: 0,
        owner,
        repo: parsed.repository.name,
        prNumber: parsed.issue.number,
        authorLogin,
        authorIsBot,
        body: boundText(parsed.comment.body) ?? "",
        createdAt: parsed.comment.created_at?.trim() || new Date().toISOString(),
      };
    }

    case "status": {
      const parsed = GiteaStatusPayloadSchema.parse(opts.rawPayload);
      const owner = parseRepositoryOwner(parsed.repository.owner);
      const isPending = parsed.state === "pending";
      const status = isPending ? "in_progress" : "completed";
      const conclusion =
        parsed.state === "success" ? "success" : isPending ? null : "failure";

      return {
        kind: "check_run_event",
        projectId: opts.projectId,
        provider: opts.provider,
        deliveryId: opts.deliveryId,
        installationId: 0,
        owner,
        repo: parsed.repository.name,
        action: status,
        headSha: parsed.sha,
        conclusion,
        status,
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

type GiteaIntegrationConfig = Extract<
  ResolvedProjectVcsConfig,
  { provider: "gitea" | "forgejo" }
>;

/** Creates a webhook verifier and payload normalizer for Gitea or Forgejo webhooks. */
export function createGiteaWebhookVerifier(
  provider: "gitea" | "forgejo"
): (opts: {
  request: Request;
  rawBody: ArrayBuffer;
  projectId: string;
  integration: GiteaIntegrationConfig;
}) => Promise<VcsWebhookVerifyResult> {
  const deliveryHeaders =
    provider === "forgejo"
      ? (["X-Forgejo-Delivery", "X-Gitea-Delivery", "X-GitHub-Delivery"] as const)
      : (["X-Gitea-Delivery", "X-Forgejo-Delivery", "X-GitHub-Delivery"] as const);
  const eventHeaders =
    provider === "forgejo"
      ? (["X-Forgejo-Event", "X-Gitea-Event", "X-GitHub-Event"] as const)
      : (["X-Gitea-Event", "X-Forgejo-Event", "X-GitHub-Event"] as const);

  return async (opts) => {
    const webhookSecret = opts.integration.secrets.webhookSecret?.trim();
    if (!webhookSecret) {
      return {
        ok: false,
        status: 401,
        code: "UNAUTHORIZED",
        message: "Webhook secret is not configured for this project",
      };
    }

    const validSignature = await verifyGiteaSignature(
      provider,
      opts.request.headers,
      opts.rawBody,
      webhookSecret
    );
    if (!validSignature) {
      return {
        ok: false,
        status: 401,
        code: "UNAUTHORIZED",
        message: "Invalid webhook signature",
      };
    }

    const deliveryId = getFirstHeader(opts.request.headers, deliveryHeaders);
    const eventType = getFirstHeader(opts.request.headers, eventHeaders);
    if (!deliveryId || !eventType) {
      return {
        ok: false,
        status: 400,
        code: "BAD_REQUEST",
        message: "Missing delivery ID or event header",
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
        provider,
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
  };
}
