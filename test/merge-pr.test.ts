import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/api/routes";
import {
  MergeWorkItemPullRequestResultSchema,
  type WorkItemMergeEligibilityPr,
  evaluateMergeEligibility,
  formatMergeIneligibleMessage,
} from "../src/domain/schemas";
import { generateUlid } from "../src/domain/ulid";
import { sanitizeVcsErrorMessage } from "../src/lib/errors";
import {
  addProjectRepository,
  getWorkItemById,
  getWorkItemDetail,
} from "../src/services/work-items";
import { upsertProjectVcsSettings } from "../src/vcs/settings";
import type { UpdateProjectVcsSettingsInput } from "../src/vcs/types";
import { maybeMergeWorkItemPullRequest } from "../src/workflows/reconcile";
import { applyTestMigrations, seedActor, seedProject } from "./helpers";

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

const BASE_PR: WorkItemMergeEligibilityPr = {
  id: "pr-1",
  repoId: "repo-1",
  provider: "github",
  owner: "acme",
  repo: "demo",
  branchName: "feat/merge-pr",
  defaultBranch: "main",
  prNumber: 42,
  prUrl: "https://github.com/acme/demo/pull/42",
  headSha: "abc123def456",
  ciStatus: "success",
  lastSyncedAt: "2027-01-01T00:00:00.000Z",
  autoMergeEnabled: false,
};

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function seedPrLink(opts: {
  workItemId: string;
  repoId: string;
  prNumber: number;
  headSha: string;
  ciStatus?: "pending" | "success" | "failure";
  prState?: "open" | "closed" | "merged";
  lastSyncedAt?: string;
}): Promise<string> {
  const id = generateUlid();
  await env.DB.prepare(
    `INSERT INTO pull_request_links (
      id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
      pr_state, ci_status, verification_r2_key, last_synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
  )
    .bind(
      id,
      opts.workItemId,
      opts.repoId,
      opts.prNumber,
      `https://github.com/acme/demo/pull/${opts.prNumber}`,
      `feat/pr-${opts.prNumber}`,
      opts.headSha,
      opts.prState ?? "open",
      opts.ciStatus ?? "success",
      opts.lastSyncedAt ?? new Date().toISOString()
    )
    .run();
  return id;
}

async function seedVerdict(opts: {
  workItemId: string;
  actorId?: string;
  reviewedSha: string;
  verdict: "pass" | "block" | "error";
  isAdvisory?: boolean;
  createdAt?: string;
}): Promise<string> {
  const id = generateUlid();
  await env.DB.prepare(
    `INSERT INTO review_verdicts (
      id, work_item_id, actor_id, focus, is_advisory, verdict,
      reviewed_sha, base_sha, frozen_default_sha, provider, model,
      summary, error_message, created_at
    ) VALUES (?, ?, ?, 'code', ?, ?, ?, NULL, NULL, 'test', 'model', 'summary', NULL, ?)`
  )
    .bind(
      id,
      opts.workItemId,
      opts.actorId ?? "reviewer-1",
      opts.isAdvisory ? 1 : 0,
      opts.verdict,
      opts.reviewedSha,
      opts.createdAt ?? new Date().toISOString()
    )
    .run();
  return id;
}

async function seedApprovalGate(opts: {
  workItemId: string;
  status: "pending" | "approved" | "rejected";
  createdAt?: string;
}): Promise<string> {
  const id = generateUlid();
  const createdAt = opts.createdAt ?? new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO approval_gates (
      id, work_item_id, gate_type, reason, requested_by, status,
      decided_by, decision_note, created_at, decided_at
    ) VALUES (?, ?, 'trust_boundary', 'needs check', 'builder-1', ?, ?, NULL, ?, ?)`
  )
    .bind(
      id,
      opts.workItemId,
      opts.status,
      opts.status === "pending" ? null : "human-1",
      createdAt,
      opts.status === "pending" ? null : createdAt
    )
    .run();
  return id;
}

async function seedReviewLease(opts: {
  projectId: string;
  workItemId: string;
  reviewedSha: string;
  expiresAtMs: number;
  focus?: string;
  actorId?: string;
}): Promise<string> {
  const leaseId = generateUlid();
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO review_leases (
      work_item_id, focus, reviewed_sha, lease_id, project_id, actor_id,
      expires_at_ms, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      opts.workItemId,
      opts.focus ?? "code",
      opts.reviewedSha,
      leaseId,
      opts.projectId,
      opts.actorId ?? "reviewer-1",
      opts.expiresAtMs,
      nowIso,
      nowIso
    )
    .run();
  return leaseId;
}

async function createInReviewItem(opts: {
  projectId: string;
  projectKey: string;
  repoId: string;
  title?: string;
}) {
  const stub = env.PROJECT_COORDINATOR.getByName(opts.projectId);
  const item = await stub.registerWorkItem({
    projectId: opts.projectId,
    projectKey: opts.projectKey,
    type: "feature",
    title: opts.title ?? "Mergeable feature",
    specMarkdown: "spec",
    acceptanceCriteria: ["merges cleanly"],
    targetRepoId: opts.repoId,
    createdBy: "seed",
  });
  const lease = await stub.claimTask({ workItemId: item.id, actorId: "builder-1" });
  await stub.submitForReview({
    workItemId: item.id,
    actorId: "builder-1",
    fencingToken: lease.fencingToken,
    summary: "Ready for review",
    filesChanged: ["src/index.ts"],
  });
  return item;
}

async function callMergeApi(
  app: ReturnType<typeof createApp>,
  workItemId: string,
  token: string,
  body?: unknown,
  overrideEnv?: Env
): Promise<Response> {
  const init: RequestInit = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  return app.request(
    new Request(`https://example.com/api/v1/work-items/${workItemId}/merge-pr`, init),
    undefined,
    overrideEnv ?? env
  );
}

describe("merge eligibility domain logic", () => {
  it("treats eligible PR as mergeable even when autoMergeEnabled is false", () => {
    const result = evaluateMergeEligibility({
      workItemStatus: "in_review",
      pr: { ...BASE_PR, autoMergeEnabled: false },
      pendingApprovalGatesCount: 0,
      hasRequiredPassVerdictForSha: true,
      hasRequiredBlockVerdictForSha: false,
      activeReviewLeasesCountForSha: 0,
      vcsProvider: "github",
      vcsEnabled: true,
      defaultMergeMethod: "SQUASH",
    });

    expect(result.eligible).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(formatMergeIneligibleMessage(result)).toContain("eligible");
  });

  it("reports each of the 8 blocker codes accurately", () => {
    const baseInput = {
      workItemStatus: "in_review" as const,
      pr: BASE_PR,
      pendingApprovalGatesCount: 0,
      hasRequiredPassVerdictForSha: true,
      hasRequiredBlockVerdictForSha: false,
      activeReviewLeasesCountForSha: 0,
      vcsProvider: "github" as const,
      vcsEnabled: true,
      defaultMergeMethod: "SQUASH" as const,
    };

    expect(
      evaluateMergeEligibility({ ...baseInput, workItemStatus: "in_progress" }).reasons
    ).toEqual(["not_in_review"]);
    expect(evaluateMergeEligibility({ ...baseInput, pr: null }).reasons).toEqual([
      "no_open_pr",
    ]);
    expect(
      evaluateMergeEligibility({ ...baseInput, pr: { ...BASE_PR, ciStatus: "pending" } })
        .reasons
    ).toEqual(["ci_not_success"]);
    expect(
      evaluateMergeEligibility({ ...baseInput, pendingApprovalGatesCount: 2 }).reasons
    ).toEqual(["pending_approval_gates"]);
    expect(
      evaluateMergeEligibility({ ...baseInput, hasRequiredPassVerdictForSha: false })
        .reasons
    ).toEqual(["missing_pass_review"]);
    expect(
      evaluateMergeEligibility({ ...baseInput, hasRequiredBlockVerdictForSha: true })
        .reasons
    ).toEqual(["blocking_review"]);
    expect(
      evaluateMergeEligibility({ ...baseInput, activeReviewLeasesCountForSha: 1 }).reasons
    ).toEqual(["active_review_lease"]);
    expect(evaluateMergeEligibility({ ...baseInput, vcsEnabled: false }).reasons).toEqual([
      "vcs_disabled",
    ]);
    expect(evaluateMergeEligibility({ ...baseInput, vcsProvider: "none" }).reasons).toEqual(
      ["vcs_disabled"]
    );

    const doneEligibility = evaluateMergeEligibility({
      ...baseInput,
      workItemStatus: "done",
    });
    expect(formatMergeIneligibleMessage(doneEligibility, "done")).toBe(
      "Work item is already merged / done"
    );

    const multi = evaluateMergeEligibility({
      ...baseInput,
      pr: { ...BASE_PR, ciStatus: "failure" },
      pendingApprovalGatesCount: 1,
      hasRequiredPassVerdictForSha: false,
      vcsEnabled: false,
    });
    expect(multi.eligible).toBe(false);
    expect(multi.reasons).toEqual([
      "ci_not_success",
      "pending_approval_gates",
      "missing_pass_review",
      "vcs_disabled",
    ]);
    const msg = formatMergeIneligibleMessage(multi);
    expect(msg).toContain("CI checks");
    expect(msg).toContain("pending approval gates");
    expect(msg).toContain("passing review verdict");
    expect(msg).toContain("VCS integration is disabled");
  });
});

describe("sanitizeVcsErrorMessage", () => {
  it("redacts headers, tokens, PEM blocks, and key-value secrets while capping length", () => {
    const raw = [
      "upstream failed:",
      "Bearer ghp_supersecret123",
      "PRIVATE-TOKEN: glpat-secret99",
      "token gto_secret42",
      "pat=github_pat_abcDEF_123456",
      "ghs_install_tok",
      "access_token=my_access&ok=1",
      '{"secret":"topsecret","password":"pw1","authorization":"Basic xyz"}',
    ].join("\n");

    const sanitized = sanitizeVcsErrorMessage(new Error(raw));
    expect(sanitized).toContain("Bearer [REDACTED]");
    expect(sanitized).toContain("PRIVATE-TOKEN: [REDACTED]");
    expect(sanitized).toContain("token [REDACTED]");
    expect(sanitized).not.toContain("ghp_supersecret123");
    expect(sanitized).not.toContain("glpat-secret99");
    expect(sanitized).not.toContain("gto_secret42");
    expect(sanitized).not.toContain("github_pat_abcDEF_123456");
    expect(sanitized).not.toContain("ghs_install_tok");
    expect(sanitized).not.toContain("my_access");
    expect(sanitized).not.toContain("topsecret");
    expect(sanitized).not.toContain("pw1");
    expect(sanitized).not.toContain("Basic xyz");
    expect(sanitized.length).toBeLessThanOrEqual(240);

    const pem =
      "boom -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecret\n-----END RSA PRIVATE KEY----- tail";
    const pemSanitized = sanitizeVcsErrorMessage(pem);
    expect(pemSanitized).toContain("[REDACTED PRIVATE KEY]");
    expect(pemSanitized).not.toContain("MIIEowIBAAKCAQEAsecret");
    expect(pemSanitized).toContain("tail");

    const longErr = sanitizeVcsErrorMessage("x".repeat(400));
    expect(longErr.length).toBe(240);
    expect(longErr.endsWith("...")).toBe(true);
  });
});

describe("merge-pr backend integration", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("getWorkItemDetail uses authoritative D1 counts beyond truncated UI slices and never exposes secrets", async () => {
    const project = await seedProject({ key: "MRGDTL" });
    const otherProject = await seedProject({ key: "MRGOTH" });
    const repo = await addProjectRepository(env.DB, project.id, {
      provider: "gitlab",
      owner: "acme",
      repo: "demo-detail",
      autoMergeEnabled: false,
    });
    const otherRepo = await addProjectRepository(env.DB, otherProject.id, {
      provider: "github",
      owner: "other",
      repo: "repo",
      autoMergeEnabled: false,
    });

    await upsertProjectVcsSettings(env, project.id, {
      provider: "gitlab",
      enabled: true,
      config: { apiBaseUrl: "https://gitlab.example.com/api/v4", mergeMethod: "REBASE" },
      secrets: { accessToken: "glpat-do-not-leak-token" },
    });

    const item = await createInReviewItem({
      projectId: project.id,
      projectKey: project.key,
      repoId: repo.id,
    });
    const headSha = "sha-authoritative-1";
    await seedPrLink({
      workItemId: item.id,
      repoId: repo.id,
      prNumber: 77,
      headSha,
      ciStatus: "success",
      lastSyncedAt: "2027-01-01T01:00:00.000Z",
    });
    // Cross-project PR with a newer timestamp must be ignored.
    await seedPrLink({
      workItemId: item.id,
      repoId: otherRepo.id,
      prNumber: 999,
      headSha: "sha-cross-project",
      ciStatus: "failure",
      lastSyncedAt: "2027-01-02T01:00:00.000Z",
    });

    // Oldest blocking verdict beyond the 30-item UI slice must still block merge.
    await seedVerdict({
      workItemId: item.id,
      reviewedSha: headSha,
      verdict: "block",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    for (let i = 0; i < 31; i += 1) {
      await seedVerdict({
        workItemId: item.id,
        reviewedSha: headSha,
        verdict: "pass",
        createdAt: new Date(Date.UTC(2026, 5, 1, 0, i)).toISOString(),
      });
    }

    // Oldest pending gate beyond the 20-item UI slice must still block merge.
    await seedApprovalGate({
      workItemId: item.id,
      status: "pending",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    for (let i = 0; i < 21; i += 1) {
      await seedApprovalGate({
        workItemId: item.id,
        status: "approved",
        createdAt: new Date(Date.UTC(2026, 5, 1, 1, i)).toISOString(),
      });
    }

    const detail = await getWorkItemDetail(env.DB, item.id);
    expect(detail.reviewVerdicts).toHaveLength(30);
    expect(detail.approvalGates).toHaveLength(20);
    expect(detail.mergeEligibility.eligible).toBe(false);
    expect(detail.mergeEligibility.pr?.prNumber).toBe(77);
    expect(detail.mergeEligibility.pr?.autoMergeEnabled).toBe(false);
    expect(detail.mergeEligibility.vcsProvider).toBe("gitlab");
    expect(detail.mergeEligibility.vcsEnabled).toBe(true);
    expect(detail.mergeEligibility.defaultMergeMethod).toBe("REBASE");
    expect(detail.mergeEligibility.reasons).toEqual([
      "pending_approval_gates",
      "blocking_review",
    ]);
    expect(JSON.stringify(detail.mergeEligibility)).not.toContain("glpat-do-not-leak-token");

    // Corrupt config_json falls back defensively to SQUASH.
    await env.DB.prepare(
      "UPDATE project_vcs_integrations SET config_json = '{not-json' WHERE project_id = ?"
    )
      .bind(project.id)
      .run();
    const fallbackDetail = await getWorkItemDetail(env.DB, item.id);
    expect(fallbackDetail.mergeEligibility.defaultMergeMethod).toBe("SQUASH");
  });

  it("merges GitHub, GitLab, and Gitea PRs when autoMergeEnabled is false, unlocks dependents, and clears leases", async () => {
    const app = createApp();
    const human = await seedActor({
      displayName: "Human Operator",
      role: "human",
      scopes: ["approvals:decide"],
    });

    const cases: Array<{
      provider: "github" | "gitlab" | "gitea";
      repoName: string;
      apiBaseUrl: string;
      mergeMethod: "SQUASH" | "MERGE" | "REBASE";
      responseFactory: () => Response;
      assertRequest: (url: string, init: RequestInit | undefined, sha: string) => void;
      expectedSha: string | null;
    }> = [
      {
        provider: "github",
        repoName: "demo-gh",
        apiBaseUrl: "https://api.github.com",
        mergeMethod: "SQUASH",
        responseFactory: () =>
          makeJsonResponse({ merged: true, sha: "gh-merge-commit-1", message: "Merged" }),
        assertRequest: (url, init, sha) => {
          expect(url).toBe("https://api.github.com/repos/acme/demo-gh/pulls/12/merge");
          expect(init?.method).toBe("PUT");
          const body = z
            .object({ sha: z.string(), merge_method: z.string() })
            .parse(JSON.parse(String(init?.body)));
          expect(body).toEqual({ sha, merge_method: "squash" });
        },
        expectedSha: "gh-merge-commit-1",
      },
      {
        provider: "gitlab",
        repoName: "demo-gl",
        apiBaseUrl: "https://gitlab.example.com/api/v4",
        mergeMethod: "MERGE",
        responseFactory: () =>
          makeJsonResponse({ state: "merged", merge_commit_sha: "gl-merge-commit-1" }),
        assertRequest: (url, init, sha) => {
          expect(url).toBe(
            "https://gitlab.example.com/api/v4/projects/acme%2Fdemo-gl/merge_requests/12/merge"
          );
          expect(init?.method).toBe("PUT");
          const body = z
            .object({ sha: z.string(), squash: z.boolean() })
            .parse(JSON.parse(String(init?.body)));
          expect(body).toEqual({ sha, squash: false });
        },
        expectedSha: "gl-merge-commit-1",
      },
      {
        provider: "gitea",
        repoName: "demo-gt",
        apiBaseUrl: "https://gitea.example.com/api/v1",
        mergeMethod: "REBASE",
        responseFactory: () => new Response(null, { status: 200 }),
        assertRequest: (url, init, sha) => {
          expect(url).toBe("https://gitea.example.com/api/v1/repos/acme/demo-gt/pulls/12/merge");
          expect(init?.method).toBe("POST");
          const body = z
            .object({ Do: z.string(), head_commit_id: z.string() })
            .parse(JSON.parse(String(init?.body)));
          expect(body).toEqual({ Do: "rebase", head_commit_id: sha });
        },
        expectedSha: null,
      },
    ];

    for (const [idx, tc] of cases.entries()) {
      const project = await seedProject({ key: `MRG${idx}` });
      const repo = await addProjectRepository(env.DB, project.id, {
        provider: tc.provider,
        owner: "acme",
        repo: tc.repoName,
        autoMergeEnabled: false,
      });

      const settingsInput: UpdateProjectVcsSettingsInput =
        tc.provider === "github"
          ? {
              provider: "github",
              enabled: true,
              config: { apiBaseUrl: tc.apiBaseUrl },
              secrets: { accessToken: `${tc.provider}-secret-token` },
            }
          : tc.provider === "gitlab"
            ? {
                provider: "gitlab",
                enabled: true,
                config: { apiBaseUrl: tc.apiBaseUrl, mergeMethod: tc.mergeMethod },
                secrets: { accessToken: `${tc.provider}-secret-token` },
              }
            : {
                provider: "gitea",
                enabled: true,
                config: { apiBaseUrl: tc.apiBaseUrl, mergeMethod: tc.mergeMethod },
                secrets: { accessToken: `${tc.provider}-secret-token` },
              };
      await upsertProjectVcsSettings(env, project.id, settingsInput);

      const stub = env.PROJECT_COORDINATOR.getByName(project.id);
      const item = await createInReviewItem({
        projectId: project.id,
        projectKey: project.key,
        repoId: repo.id,
      });
      const downstream = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "chore",
        title: "Downstream task",
        specMarkdown: "spec",
        acceptanceCriteria: ["unlocked"],
        createdBy: "seed",
      });
      await stub.addDependency(item.id, downstream.id);
      expect((await getWorkItemById(env.DB, downstream.id)).status).toBe("blocked");

      const headSha = `head-sha-${tc.provider}`;
      await seedPrLink({
        workItemId: item.id,
        repoId: repo.id,
        prNumber: 12,
        headSha,
        ciStatus: "success",
      });
      await seedVerdict({
        workItemId: item.id,
        reviewedSha: headSha,
        verdict: "pass",
      });
      // Expired review lease should not block merge and should be cleared on merge.
      await seedReviewLease({
        projectId: project.id,
        workItemId: item.id,
        reviewedSha: headSha,
        expiresAtMs: Date.now() - 10_000,
      });

      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        tc.assertRequest(String(input), init, headSha);
        return tc.responseFactory();
      });
      globalThis.fetch = fetchMock;

      // Auto-merge must remain disabled when repo.autoMergeEnabled === false.
      const autoMergeRes = await maybeMergeWorkItemPullRequest(env, item.id);
      expect(autoMergeRes).toEqual({ merged: false, unlockedWorkItemIds: [] });
      expect(fetchMock).not.toHaveBeenCalled();

      const res = await callMergeApi(app, item.id, human.token, {
        prNumber: 12,
        headSha,
      });
      expect(res.status).toBe(200);
      const body = MergeWorkItemPullRequestResultSchema.parse(await res.json());
      expect(body).toEqual({
        merged: true,
        prNumber: 12,
        headSha,
        mergeCommitSha: tc.expectedSha,
        status: "done",
        unlockedWorkItemIds: [downstream.id],
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      expect((await getWorkItemById(env.DB, item.id)).status).toBe("done");
      expect((await getWorkItemById(env.DB, downstream.id)).status).toBe("ready");

      const prRow = z
        .object({ pr_state: z.string() })
        .parse(
          await env.DB.prepare(
            "SELECT pr_state FROM pull_request_links WHERE work_item_id = ? AND pr_number = 12"
          )
            .bind(item.id)
            .first()
        );
      expect(prRow.pr_state).toBe("merged");

      const leaseCount = z
        .object({ cnt: z.number() })
        .parse(
          await env.DB.prepare(
            "SELECT COUNT(*) AS cnt FROM review_leases WHERE work_item_id = ?"
          )
            .bind(item.id)
            .first()
        );
      expect(leaseCount.cnt).toBe(0);

      const eventRow = z
        .object({ payload_json: z.string() })
        .parse(
          await env.DB.prepare(
            "SELECT payload_json FROM project_events WHERE work_item_id = ? AND event_type = 'pr_event' ORDER BY seq DESC LIMIT 1"
          )
            .bind(item.id)
            .first()
        );
      const payload = z
        .object({
          mergedByBackend: z.boolean(),
          mergedByManualUi: z.boolean(),
          mergedByActorId: z.string(),
          headSha: z.string(),
        })
        .parse(JSON.parse(eventRow.payload_json));
      expect(payload).toEqual({
        mergedByBackend: true,
        mergedByManualUi: true,
        mergedByActorId: human.actor.id,
        headSha,
      });
    }
  });

  it("enforces human role and approvals:decide scope", async () => {
    const app = createApp();
    const project = await seedProject({ key: "MRGAUTH" });
    const repo = await addProjectRepository(env.DB, project.id, {
      provider: "github",
      owner: "acme",
      repo: "demo-auth",
      autoMergeEnabled: false,
    });
    const item = await createInReviewItem({
      projectId: project.id,
      projectKey: project.key,
      repoId: repo.id,
    });

    const agentWithScope = await seedActor({
      displayName: "Agent with decide",
      role: "builder_agent",
      scopes: ["approvals:decide"],
    });
    const humanWithoutScope = await seedActor({
      displayName: "Human read-only",
      role: "human",
      scopes: ["tasks:read"],
    });

    const r1 = await callMergeApi(app, item.id, agentWithScope.token);
    expect(r1.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await r1.json()).error.code).toBe("FORBIDDEN");

    const r2 = await callMergeApi(app, item.id, humanWithoutScope.token);
    expect(r2.status).toBe(403);
    expect(ErrorEnvelopeSchema.parse(await r2.json()).error.code).toBe("FORBIDDEN");
  });

  it("returns 409 CONFLICT for stale SHA, mismatched PR, ineligible states, already done, disabled VCS, missing credentials, and merged=false", async () => {
    const app = createApp();
    const human = await seedActor({
      displayName: "Human Operator",
      role: "human",
      scopes: ["approvals:decide"],
    });
    const project = await seedProject({ key: "MRG409" });
    const repo = await addProjectRepository(env.DB, project.id, {
      provider: "github",
      owner: "acme",
      repo: "demo-409",
      autoMergeEnabled: false,
    });
    const item = await createInReviewItem({
      projectId: project.id,
      projectKey: project.key,
      repoId: repo.id,
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    // No VCS integration enabled yet.
    const headSha = "sha-409-test";
    await seedPrLink({
      workItemId: item.id,
      repoId: repo.id,
      prNumber: 20,
      headSha,
      ciStatus: "pending",
    });
    await seedVerdict({ workItemId: item.id, reviewedSha: headSha, verdict: "block" });
    const gateId = await seedApprovalGate({ workItemId: item.id, status: "pending" });
    const leaseId = await seedReviewLease({
      projectId: project.id,
      workItemId: item.id,
      reviewedSha: headSha,
      expiresAtMs: Date.now() + 60_000,
    });

    const mismatchRes = await callMergeApi(app, item.id, human.token, { prNumber: 999 });
    expect(mismatchRes.status).toBe(409);

    const staleRes = await callMergeApi(app, item.id, human.token, { headSha: "old-sha" });
    expect(staleRes.status).toBe(409);

    const ineligibleRes = await callMergeApi(app, item.id, human.token);
    expect(ineligibleRes.status).toBe(409);
    const ineligibleMsg = ErrorEnvelopeSchema.parse(await ineligibleRes.json()).error
      .message;
    expect(ineligibleMsg).toContain("CI checks");
    expect(ineligibleMsg).toContain("pending approval gates");
    expect(ineligibleMsg).toContain("passing review verdict");
    expect(ineligibleMsg).toContain("blocking review verdict");
    expect(ineligibleMsg).toContain("active review lease");
    expect(ineligibleMsg).toContain("VCS integration is disabled");

    // Clear blockers except VCS credentials.
    await env.DB.prepare("UPDATE pull_request_links SET ci_status = 'success' WHERE work_item_id = ?")
      .bind(item.id)
      .run();
    await env.DB.prepare("DELETE FROM review_verdicts WHERE work_item_id = ?")
      .bind(item.id)
      .run();
    await seedVerdict({ workItemId: item.id, reviewedSha: headSha, verdict: "pass" });
    await env.DB.prepare("UPDATE approval_gates SET status = 'approved' WHERE id = ?")
      .bind(gateId)
      .run();
    await env.DB.prepare("DELETE FROM review_leases WHERE lease_id = ?")
      .bind(leaseId)
      .run();

    // Enabled VCS with no credentials -> 409 missing required credentials.
    await upsertProjectVcsSettings(env, project.id, {
      provider: "github",
      enabled: true,
      config: { apiBaseUrl: "https://api.github.com" },
    });
    const noCredsRes = await callMergeApi(app, item.id, human.token);
    expect(noCredsRes.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(await noCredsRes.json()).error.message).toContain(
      "missing required credentials"
    );

    // Add credentials and test { merged: false }.
    await upsertProjectVcsSettings(env, project.id, {
      provider: "github",
      enabled: true,
      config: { apiBaseUrl: "https://api.github.com" },
      secrets: { accessToken: "ghp_test_token" },
    });
    globalThis.fetch = vi.fn<typeof fetch>(async () =>
      makeJsonResponse({ merged: false, sha: null, message: "not merged" })
    );
    const notMergedRes = await callMergeApi(app, item.id, human.token);
    expect(notMergedRes.status).toBe(409);
    expect((await getWorkItemById(env.DB, item.id)).status).toBe("in_review");

    // Upstream 409 -> 409 with redacted message and item stays in_review.
    globalThis.fetch = vi.fn<typeof fetch>(async () =>
      new Response("conflict Bearer ghp_secret_409", { status: 409 })
    );
    const gh409 = await callMergeApi(app, item.id, human.token);
    expect(gh409.status).toBe(409);
    const gh409Msg = ErrorEnvelopeSchema.parse(await gh409.json()).error.message;
    expect(gh409Msg).toContain("Bearer [REDACTED]");
    expect(gh409Msg).not.toContain("ghp_secret_409");
    expect((await getWorkItemById(env.DB, item.id)).status).toBe("in_review");

    // Upstream 500 -> 502 with redacted message and item stays in_review.
    globalThis.fetch = vi.fn<typeof fetch>(async () =>
      new Response("boom PRIVATE-TOKEN: glpat-secret-500", { status: 500 })
    );
    const gh500 = await callMergeApi(app, item.id, human.token);
    expect(gh500.status).toBe(502);
    const gh500Body = ErrorEnvelopeSchema.parse(await gh500.json());
    expect(gh500Body.error.code).toBe("BAD_GATEWAY");
    expect(gh500Body.error.message).toContain("PRIVATE-TOKEN: [REDACTED]");
    expect(gh500Body.error.message).not.toContain("glpat-secret-500");
    expect((await getWorkItemById(env.DB, item.id)).status).toBe("in_review");

    // Not in_review item -> 409.
    const backlogItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Not in review",
      specMarkdown: "spec",
      acceptanceCriteria: ["x"],
      createdBy: "seed",
    });
    const notInReviewRes = await callMergeApi(app, backlogItem.id, human.token);
    expect(notInReviewRes.status).toBe(409);

    // Already done item -> 409.
    await stub.markMergedAndUnlock({
      workItemId: item.id,
      prNumber: 20,
      mergedAt: new Date().toISOString(),
    });
    const doneRes = await callMergeApi(app, item.id, human.token, { prNumber: 20, headSha });
    expect(doneRes.status).toBe(409);
    expect(ErrorEnvelopeSchema.parse(await doneRes.json()).error.message).toBe(
      "Work item is already merged / done"
    );
  });

  it("returns 200 merged=true when recordProjectEvent fails after markMergedAndUnlock", async () => {
    const app = createApp();
    const human = await seedActor({
      displayName: "Human Operator",
      role: "human",
      scopes: ["approvals:decide"],
    });
    const project = await seedProject({ key: "MRGPART" });
    const repo = await addProjectRepository(env.DB, project.id, {
      provider: "github",
      owner: "acme",
      repo: "demo-part",
      autoMergeEnabled: false,
    });
    await upsertProjectVcsSettings(env, project.id, {
      provider: "github",
      enabled: true,
      config: { apiBaseUrl: "https://api.github.com" },
      secrets: { accessToken: "ghp_part_secret" },
    });

    const item = await createInReviewItem({
      projectId: project.id,
      projectKey: project.key,
      repoId: repo.id,
    });
    const headSha = "sha-partial-1";
    await seedPrLink({
      workItemId: item.id,
      repoId: repo.id,
      prNumber: 55,
      headSha,
      ciStatus: "success",
    });
    await seedVerdict({ workItemId: item.id, reviewedSha: headSha, verdict: "pass" });

    globalThis.fetch = vi.fn<typeof fetch>(async () =>
      makeJsonResponse({ merged: true, sha: "partial-commit-sha" })
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realNs = env.PROJECT_COORDINATOR;
    const wrappedEnv: Env = {
      ...env,
      PROJECT_COORDINATOR: Object.create(realNs, {
        getByName: {
          value(name: string) {
            const realStub = realNs.getByName(name);
            return {
              markMergedAndUnlock: (input: Parameters<typeof realStub.markMergedAndUnlock>[0]) =>
                realStub.markMergedAndUnlock(input),
              recordProjectEvent: async () => {
                throw new Error("event log down Bearer ghp_evt_secret");
              },
            };
          },
        },
      }),
    };

    const res = await callMergeApi(app, item.id, human.token, { prNumber: 55, headSha }, wrappedEnv);
    expect(res.status).toBe(200);
    const body = MergeWorkItemPullRequestResultSchema.parse(await res.json());
    expect(body.merged).toBe(true);
    expect(body.status).toBe("done");
    expect((await getWorkItemById(env.DB, item.id)).status).toBe("done");

    const warnLogs = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warnLogs.some((l) => l.includes("vcs_manual_merge_event_failed"))).toBe(true);
    expect(warnLogs.some((l) => l.includes("ghp_evt_secret"))).toBe(false);
    expect(warnLogs.some((l) => l.includes("Bearer [REDACTED]"))).toBe(true);
  });
});
