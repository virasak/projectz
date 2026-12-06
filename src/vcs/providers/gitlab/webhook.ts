import { ZodError, z } from "zod";
import { sha256Hex } from "../../../auth/crypto";
import {
  GitLabNamespaceSchema,
  HttpUrlSchema,
  RepoIdentifierPartSchema,
} from "../../../domain/schemas";
import type { VcsQueueMessage } from "../../../domain/types";
import { timingSafeEqualString } from "../../crypto";
import type { ResolvedProjectVcsConfig, VcsWebhookVerifyResult } from "../../types";

const TEXT_DECODER = new TextDecoder();
const MAX_BOUNDED_TEXT_CHARS = 8_192;
const GITLAB_BOT_USERNAME_RE = /^(?:project|group)_\d+_bot/i;

function splitPathWithNamespace(
  pathWithNamespace: string
): { owner: string; repo: string } | null {
  const trimmed = pathWithNamespace.trim();
  const lastSlash = trimmed.lastIndexOf("/");
  if (lastSlash <= 0 || lastSlash >= trimmed.length - 1) {
    return null;
  }

  const ownerResult = GitLabNamespaceSchema.safeParse(trimmed.slice(0, lastSlash));
  const repoResult = RepoIdentifierPartSchema.safeParse(trimmed.slice(lastSlash + 1));
  if (!ownerResult.success || !repoResult.success) {
    return null;
  }

  return {
    owner: ownerResult.data,
    repo: repoResult.data,
  };
}

const GitLabProjectSchema = z.object({
  path_with_namespace: z
    .string()
    .min(1)
    .transform((value, ctx) => {
      const split = splitPathWithNamespace(value);
      if (!split) {
        ctx.addIssue({
          code: "custom",
          message: "Invalid GitLab project path_with_namespace",
        });
        return z.NEVER;
      }
      return split;
    }),
});

const GitLabUserSchema = z
  .object({
    username: z.string().nullable().optional(),
    bot: z.boolean().nullable().optional(),
  })
  .nullable()
  .optional();

const MergeRequestWebhookPayloadSchema = z.object({
  object_kind: z.literal("merge_request"),
  project: GitLabProjectSchema,
  user: GitLabUserSchema,
  object_attributes: z.object({
    iid: z.number().int().positive(),
    action: z.string().min(1),
    state: z.string().min(1).optional(),
    url: HttpUrlSchema,
    description: z.string().nullable().optional(),
    source_branch: z.string().min(1),
    oldrev: z.string().nullable().optional(),
    merged_at: z.string().nullable().optional(),
    updated_at: z.string().nullable().optional(),
    last_commit: z
      .object({
        id: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
});

const PipelineWebhookPayloadSchema = z.object({
  object_kind: z.literal("pipeline"),
  project: GitLabProjectSchema,
  object_attributes: z.object({
    sha: z.string().min(1),
    status: z.string().min(1),
    url: z.string().nullable().optional(),
  }),
  merge_request: z
    .object({
      iid: z.number().int().positive(),
    })
    .nullable()
    .optional(),
});

const NoteWebhookPayloadSchema = z.object({
  object_kind: z.literal("note"),
  project: GitLabProjectSchema,
  user: GitLabUserSchema,
  object_attributes: z.object({
    noteable_type: z.string().min(1),
    note: z.string().nullable().optional(),
    system: z.boolean().optional(),
    created_at: z.string().nullable().optional(),
  }),
  merge_request: z
    .object({
      iid: z.number().int().positive(),
    })
    .nullable()
    .optional(),
});

const GenericJsonObjectSchema = z.record(z.string(), z.unknown());
const NonEmptyShaSchema = z.string().min(1);

function boundText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value.length > MAX_BOUNDED_TEXT_CHARS
    ? value.slice(0, MAX_BOUNDED_TEXT_CHARS)
    : value;
}

function isGitLabBot(
  user: { username?: string | null; bot?: boolean | null } | null | undefined
): boolean {
  if (user?.bot === true) {
    return true;
  }
  const username = user?.username?.trim() ?? "";
  return GITLAB_BOT_USERNAME_RE.test(username) || username.endsWith("[bot]");
}

function resolveAuthor(
  user: { username?: string | null; bot?: boolean | null } | null | undefined
): { authorLogin: string; authorIsBot: boolean } {
  const authorLogin = user?.username?.trim() || "unknown";
  return {
    authorLogin,
    authorIsBot: isGitLabBot(user),
  };
}

function parseMergeRequestEvent(opts: {
  projectId: string;
  deliveryId: string;
  rawPayload: unknown;
}): VcsQueueMessage | null {
  const parsed = MergeRequestWebhookPayloadSchema.parse(opts.rawPayload);
  const { owner, repo } = parsed.project.path_with_namespace;
  const attrs = parsed.object_attributes;

  const buildPullRequestEvent = (
    action: string,
    prState: "open" | "closed" | "merged",
    merged: boolean,
    mergedAt: string | null = null
  ): VcsQueueMessage => {
    const headSha = NonEmptyShaSchema.parse(attrs.last_commit?.id);
    return {
      kind: "pull_request_event",
      projectId: opts.projectId,
      provider: "gitlab",
      deliveryId: opts.deliveryId,
      installationId: 0,
      owner,
      repo,
      prNumber: attrs.iid,
      action,
      merged,
      mergedAt,
      headSha,
      branchName: attrs.source_branch,
      prUrl: attrs.url,
      prState,
      prBody: boundText(attrs.description),
    };
  };

  const buildReviewEvent = (reviewState: string, body: string): VcsQueueMessage => {
    const { authorLogin, authorIsBot } = resolveAuthor(parsed.user);
    return {
      kind: "pull_request_review_event",
      projectId: opts.projectId,
      provider: "gitlab",
      deliveryId: opts.deliveryId,
      installationId: 0,
      owner,
      repo,
      prNumber: attrs.iid,
      action: "submitted",
      reviewState,
      authorLogin,
      authorIsBot,
      body,
      submittedAt: attrs.updated_at ?? new Date().toISOString(),
    };
  };

  switch (attrs.action) {
    case "open":
      return buildPullRequestEvent("opened", "open", false);
    case "reopen":
      return buildPullRequestEvent("reopened", "open", false);
    case "update":
      if (typeof attrs.oldrev !== "string" || attrs.oldrev.trim().length === 0) {
        return null;
      }
      return buildPullRequestEvent("synchronize", "open", false);
    case "close":
      return buildPullRequestEvent("closed", "closed", false);
    case "merge":
      return buildPullRequestEvent(
        "closed",
        "merged",
        true,
        attrs.merged_at ?? attrs.updated_at ?? null
      );
    case "approved":
    case "approval":
      return buildReviewEvent("approved", "");
    case "unapproved":
    case "unapproval":
      return buildReviewEvent("commented", "Unapproved merge request");
    case "changes_requested":
      return buildReviewEvent("changes_requested", "");
    default:
      return null;
  }
}

function mapPipelineStatus(rawStatus: string): {
  status: string;
  conclusion: string | null;
} {
  switch (rawStatus) {
    case "success":
      return { status: "completed", conclusion: "success" };
    case "failed":
      return { status: "completed", conclusion: "failure" };
    case "canceled":
      return { status: "completed", conclusion: "cancelled" };
    default:
      return { status: rawStatus, conclusion: null };
  }
}

function parsePipelineEvent(opts: {
  projectId: string;
  deliveryId: string;
  rawPayload: unknown;
}): VcsQueueMessage {
  const parsed = PipelineWebhookPayloadSchema.parse(opts.rawPayload);
  const { owner, repo } = parsed.project.path_with_namespace;
  const rawStatus = parsed.object_attributes.status;
  const { status, conclusion } = mapPipelineStatus(rawStatus);

  return {
    kind: "check_suite_event",
    projectId: opts.projectId,
    provider: "gitlab",
    deliveryId: opts.deliveryId,
    installationId: 0,
    owner,
    repo,
    action: status === "completed" ? "completed" : rawStatus,
    headSha: parsed.object_attributes.sha,
    status,
    conclusion,
    prNumbers: parsed.merge_request?.iid ? [parsed.merge_request.iid] : undefined,
    appName: "GitLab CI",
  };
}

function parseNoteEvent(opts: {
  projectId: string;
  deliveryId: string;
  rawPayload: unknown;
}): VcsQueueMessage | null {
  const parsed = NoteWebhookPayloadSchema.parse(opts.rawPayload);
  if (
    parsed.object_attributes.noteable_type !== "MergeRequest" ||
    !parsed.merge_request?.iid ||
    parsed.object_attributes.system === true
  ) {
    return null;
  }

  const { owner, repo } = parsed.project.path_with_namespace;
  const { authorLogin, authorIsBot } = resolveAuthor(parsed.user);
  return {
    kind: "issue_comment_event",
    projectId: opts.projectId,
    provider: "gitlab",
    deliveryId: opts.deliveryId,
    installationId: 0,
    owner,
    repo,
    prNumber: parsed.merge_request.iid,
    authorLogin,
    authorIsBot,
    body: boundText(parsed.object_attributes.note) ?? "",
    createdAt: parsed.object_attributes.created_at ?? new Date().toISOString(),
  };
}

function parseGitLabQueueMessage(opts: {
  projectId: string;
  deliveryId: string;
  rawPayload: unknown;
}): VcsQueueMessage | null {
  const record = GenericJsonObjectSchema.parse(opts.rawPayload);
  switch (record.object_kind) {
    case "merge_request":
      return parseMergeRequestEvent(opts);
    case "pipeline":
      return parsePipelineEvent(opts);
    case "note":
      return parseNoteEvent(opts);
    default:
      return null;
  }
}

/** Verifies a GitLab webhook secret token and parses supported events into a normalized queue message. */
export async function verifyAndParseGitLabWebhook(opts: {
  request: Request;
  rawBody: ArrayBuffer;
  projectId: string;
  integration: Extract<ResolvedProjectVcsConfig, { provider: "gitlab" }>;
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

  const tokenHeader = opts.request.headers.get("X-Gitlab-Token")?.trim() ?? "";
  const validToken = await timingSafeEqualString(tokenHeader, webhookSecret);
  if (!validToken) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      message: "Invalid GitLab webhook token",
    };
  }

  const eventType = opts.request.headers.get("X-Gitlab-Event")?.trim();
  if (!eventType) {
    return {
      ok: false,
      status: 400,
      code: "BAD_REQUEST",
      message: "Missing X-Gitlab-Event header",
    };
  }

  const rawBodyText = TEXT_DECODER.decode(opts.rawBody);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBodyText);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "BAD_REQUEST",
      message: "Webhook body must be valid JSON",
    };
  }

  const deliveryId =
    opts.request.headers.get("X-Gitlab-Event-UUID")?.trim() ||
    `gl-${await sha256Hex(rawBodyText)}`;

  try {
    const message = parseGitLabQueueMessage({
      projectId: opts.projectId,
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
