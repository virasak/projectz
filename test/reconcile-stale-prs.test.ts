import {
  createExecutionContext,
  createScheduledController,
  env,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  PullRequestLinkRowSchema,
  ReconcileStalePrsResultSchema,
  VcsWebhookDeliveriesResponseSchema,
} from "../src/domain/schemas";
import { generateUlid } from "../src/domain/ulid";
import worker from "../src/index";
import { addProjectRepository, getWorkItemById } from "../src/services/work-items";
import { GiteaClient } from "../src/vcs/providers/gitea/client";
import { GitHubClient } from "../src/vcs/providers/github/client";
import { GitLabClient } from "../src/vcs/providers/gitlab/client";
import { upsertProjectVcsSettings } from "../src/vcs/settings";
import type { VcsClient, VcsPullRequestSnapshot } from "../src/vcs/types";
import { reconcileJoinedItemKey, reconcileStaleOpenPrLinks } from "../src/workflows/reconcile";
import { applyTestMigrations, seedActor, seedProject } from "./helpers";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeMockVcsClient(
  getPullRequest: VcsClient["getPullRequest"]
): VcsClient {
  return {
    getPullRequest,
    upsertPrComment: async () => ({
      id: 1,
      htmlUrl: "https://example.com/pr/1#comment-1",
      updated: false,
    }),
    enablePullRequestAutoMerge: async () => ({
      pullRequestId: "PR_1",
      enabledAt: null,
    }),
    mergePullRequest: async () => ({
      merged: true,
      sha: "merged-sha-1",
    }),
    testConnection: async () => ({
      ok: true,
      provider: "github",
      apiBaseUrl: "https://api.github.com",
      account: "bot",
      message: "ok",
    }),
  };
}

async function seedPrLink(opts: {
  workItemId: string;
  repoId: string;
  prNumber: number;
  prUrl?: string;
  branchName?: string;
  headSha?: string;
  prState?: "open" | "closed" | "merged";
  lastSyncedAt: string;
}): Promise<string> {
  const id = generateUlid();
  await env.DB.prepare(
    `INSERT INTO pull_request_links (
      id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
      pr_state, ci_status, verification_r2_key, last_synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`
  )
    .bind(
      id,
      opts.workItemId,
      opts.repoId,
      opts.prNumber,
      opts.prUrl ?? `https://github.com/acme/demo/pull/${opts.prNumber}`,
      opts.branchName ?? `feat/pr-${opts.prNumber}`,
      opts.headSha ?? `sha-${opts.prNumber}`,
      opts.prState ?? "open",
      opts.lastSyncedAt
    )
    .run();
  return id;
}

describe("VCS client getPullRequest", () => {
  it("parses open, closed, and merged GitHub PRs and rejects invalid payloads", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new GitHubClient({
      accessToken: "ghp_test",
      fetchImpl: fetchMock,
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        number: 11,
        state: "open",
        merged: false,
        merged_at: null,
        html_url: "https://github.com/acme/app/pull/11",
        head: { sha: "sha-open", ref: "feat/open" },
      })
    );
    expect(await client.getPullRequest({ owner: "acme", repo: "app", prNumber: 11 })).toEqual({
      prNumber: 11,
      state: "open",
      merged: false,
      mergedAt: null,
      headSha: "sha-open",
      branchName: "feat/open",
      prUrl: "https://github.com/acme/app/pull/11",
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        number: 12,
        state: "closed",
        merged: false,
        merged_at: null,
        html_url: "https://github.com/acme/app/pull/12",
        head: { sha: "sha-closed", ref: "feat/closed" },
      })
    );
    expect(await client.getPullRequest({ owner: "acme", repo: "app", prNumber: 12 })).toEqual({
      prNumber: 12,
      state: "closed",
      merged: false,
      mergedAt: null,
      headSha: "sha-closed",
      branchName: "feat/closed",
      prUrl: "https://github.com/acme/app/pull/12",
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        number: 13,
        state: "closed",
        merged: true,
        merged_at: "2026-12-01T00:00:00.000Z",
        html_url: "https://github.com/acme/app/pull/13",
        head: { sha: "sha-merged", ref: "feat/merged" },
      })
    );
    expect(await client.getPullRequest({ owner: "acme", repo: "app", prNumber: 13 })).toEqual({
      prNumber: 13,
      state: "merged",
      merged: true,
      mergedAt: "2026-12-01T00:00:00.000Z",
      headSha: "sha-merged",
      branchName: "feat/merged",
      prUrl: "https://github.com/acme/app/pull/13",
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        number: 14,
        state: "closed",
        merged_at: "2026-12-02T00:00:00.000Z",
        html_url: "https://github.com/acme/app/pull/14",
        head: { sha: "sha-merged-at", ref: "feat/merged-at" },
      })
    );
    expect(await client.getPullRequest({ owner: "acme", repo: "app", prNumber: 14 })).toEqual({
      prNumber: 14,
      state: "merged",
      merged: true,
      mergedAt: "2026-12-02T00:00:00.000Z",
      headSha: "sha-merged-at",
      branchName: "feat/merged-at",
      prUrl: "https://github.com/acme/app/pull/14",
    });

    fetchMock.mockResolvedValueOnce(makeJsonResponse({ number: -1, state: "wat" }));
    await expect(
      client.getPullRequest({ owner: "acme", repo: "app", prNumber: 15 })
    ).rejects.toBeInstanceOf(z.ZodError);
  });

  it("parses GitLab MRs including locked -> open and diff_refs.head_sha fallback", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new GitLabClient({
      accessToken: "glpat_test",
      fetchImpl: fetchMock,
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        iid: 21,
        state: "opened",
        merged_at: null,
        sha: "gl-open",
        source_branch: "feat/open",
        web_url: "https://gitlab.com/org/sub/repo/-/merge_requests/21",
      })
    );
    expect(await client.getPullRequest({ owner: "org/sub", repo: "repo", prNumber: 21 })).toEqual({
      prNumber: 21,
      state: "open",
      merged: false,
      mergedAt: null,
      headSha: "gl-open",
      branchName: "feat/open",
      prUrl: "https://gitlab.com/org/sub/repo/-/merge_requests/21",
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      "/projects/org%2Fsub%2Frepo/merge_requests/21"
    );

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        iid: 22,
        state: "closed",
        merged_at: null,
        sha: null,
        diff_refs: { head_sha: "gl-fallback-sha" },
        source_branch: "feat/closed",
        web_url: "https://gitlab.com/org/sub/repo/-/merge_requests/22",
      })
    );
    expect(await client.getPullRequest({ owner: "org/sub", repo: "repo", prNumber: 22 })).toEqual({
      prNumber: 22,
      state: "closed",
      merged: false,
      mergedAt: null,
      headSha: "gl-fallback-sha",
      branchName: "feat/closed",
      prUrl: "https://gitlab.com/org/sub/repo/-/merge_requests/22",
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        iid: 23,
        state: "merged",
        merged_at: "2026-12-03T00:00:00.000Z",
        sha: "gl-merged",
        source_branch: "feat/merged",
        web_url: "https://gitlab.com/org/sub/repo/-/merge_requests/23",
      })
    );
    expect(await client.getPullRequest({ owner: "org/sub", repo: "repo", prNumber: 23 })).toEqual({
      prNumber: 23,
      state: "merged",
      merged: true,
      mergedAt: "2026-12-03T00:00:00.000Z",
      headSha: "gl-merged",
      branchName: "feat/merged",
      prUrl: "https://gitlab.com/org/sub/repo/-/merge_requests/23",
    });

    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        iid: 24,
        state: "locked",
        merged_at: null,
        sha: null,
        diff_refs: null,
        source_branch: "feat/locked",
        web_url: "https://gitlab.com/org/sub/repo/-/merge_requests/24",
      })
    );
    expect(await client.getPullRequest({ owner: "org/sub", repo: "repo", prNumber: 24 })).toEqual({
      prNumber: 24,
      state: "open",
      merged: false,
      mergedAt: null,
      headSha: "",
      branchName: "feat/locked",
      prUrl: "https://gitlab.com/org/sub/repo/-/merge_requests/24",
    });
  });

  it("parses Gitea and Forgejo PRs including merged_at with null merged flag", async () => {
    for (const provider of ["gitea", "forgejo"] as const) {
      const fetchMock = vi.fn<typeof fetch>();
      const client = new GiteaClient({
        provider,
        accessToken: "gto_test",
        apiBaseUrl: `https://${provider}.example.com/api/v1`,
        fetchImpl: fetchMock,
      });

      fetchMock.mockResolvedValueOnce(
        makeJsonResponse({
          number: 31,
          state: "open",
          merged: false,
          merged_at: null,
          html_url: `https://${provider}.example.com/acme/repo/pulls/31`,
          head: { sha: "gt-open", ref: "feat/open" },
        })
      );
      expect(await client.getPullRequest({ owner: "acme", repo: "repo", prNumber: 31 })).toEqual({
        prNumber: 31,
        state: "open",
        merged: false,
        mergedAt: null,
        headSha: "gt-open",
        branchName: "feat/open",
        prUrl: `https://${provider}.example.com/acme/repo/pulls/31`,
      });

      fetchMock.mockResolvedValueOnce(
        makeJsonResponse({
          number: 32,
          state: "closed",
          merged: false,
          merged_at: null,
          html_url: `https://${provider}.example.com/acme/repo/pulls/32`,
          head: { sha: "gt-closed", ref: "feat/closed" },
        })
      );
      expect(await client.getPullRequest({ owner: "acme", repo: "repo", prNumber: 32 })).toEqual({
        prNumber: 32,
        state: "closed",
        merged: false,
        mergedAt: null,
        headSha: "gt-closed",
        branchName: "feat/closed",
        prUrl: `https://${provider}.example.com/acme/repo/pulls/32`,
      });

      fetchMock.mockResolvedValueOnce(
        makeJsonResponse({
          number: 33,
          state: "closed",
          merged: null,
          merged_at: "2026-12-04T00:00:00.000Z",
          html_url: `https://${provider}.example.com/acme/repo/pulls/33`,
          head: { sha: "gt-merged", ref: "feat/merged" },
        })
      );
      expect(await client.getPullRequest({ owner: "acme", repo: "repo", prNumber: 33 })).toEqual({
        prNumber: 33,
        state: "merged",
        merged: true,
        mergedAt: "2026-12-04T00:00:00.000Z",
        headSha: "gt-merged",
        branchName: "feat/merged",
        prUrl: `https://${provider}.example.com/acme/repo/pulls/33`,
      });
    }
  });
});

describe("reconcileStaleOpenPrLinks", () => {
  const baseNow = new Date("2026-12-26T09:00:00.000Z");
  const staleIso = "2026-12-26T06:00:00.000Z";
  const olderStaleIso = "2026-12-26T05:00:00.000Z";
  const freshIso = "2026-12-26T08:45:00.000Z";

  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reconciles merged, closed, still-open, and erroring links without aborting", async () => {
    const project = await seedProject({ key: "RECON" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "demo",
      installationId: 42,
    });
    await upsertProjectVcsSettings(env, project.id, {
      provider: "github",
      enabled: true,
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const mergedItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Merged task",
      specMarkdown: "spec",
      acceptanceCriteria: ["done"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });
    const downstreamItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Downstream blocked task",
      specMarkdown: "spec",
      acceptanceCriteria: ["unlocked"],
      targetRepoId: repo.id,
      blockerIds: [mergedItem.id],
      createdBy: "seed",
    });
    expect(downstreamItem.status).toBe("blocked");

    const closedItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "bug",
      title: "Closed unmerged task",
      specMarkdown: "spec",
      acceptanceCriteria: ["stays in_review"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });
    const openItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Still open task",
      specMarkdown: "spec",
      acceptanceCriteria: ["bumped"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });
    const errorItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Failing fetch task",
      specMarkdown: "spec",
      acceptanceCriteria: ["redacted error"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });

    const mergedLease = await stub.claimTask({ workItemId: mergedItem.id, actorId: "b1" });
    await stub.submitForReview({
      workItemId: mergedItem.id,
      actorId: "b1",
      fencingToken: mergedLease.fencingToken,
      summary: "ready",
      filesChanged: ["src/a.ts"],
    });
    const closedLease = await stub.claimTask({ workItemId: closedItem.id, actorId: "b1" });
    await stub.submitForReview({
      workItemId: closedItem.id,
      actorId: "b1",
      fencingToken: closedLease.fencingToken,
      summary: "ready",
      filesChanged: ["src/b.ts"],
    });

    await seedPrLink({
      workItemId: mergedItem.id,
      repoId: repo.id,
      prNumber: 101,
      lastSyncedAt: staleIso,
    });
    await seedPrLink({
      workItemId: closedItem.id,
      repoId: repo.id,
      prNumber: 102,
      lastSyncedAt: staleIso,
    });
    const openLinkId = await seedPrLink({
      workItemId: openItem.id,
      repoId: repo.id,
      prNumber: 103,
      lastSyncedAt: staleIso,
    });
    await seedPrLink({
      workItemId: errorItem.id,
      repoId: repo.id,
      prNumber: 104,
      lastSyncedAt: olderStaleIso,
    });

    const client = makeMockVcsClient(async ({ prNumber }): Promise<VcsPullRequestSnapshot> => {
      if (prNumber === 101) {
        return {
          prNumber: 101,
          state: "merged",
          merged: true,
          mergedAt: "2026-12-26T07:00:00.000Z",
          headSha: "sha-101-final",
          branchName: "feat/pr-101",
          prUrl: "https://github.com/acme/demo/pull/101",
        };
      }
      if (prNumber === 102) {
        return {
          prNumber: 102,
          state: "closed",
          merged: false,
          mergedAt: null,
          headSha: "sha-102",
          branchName: "feat/pr-102",
          prUrl: "https://github.com/acme/demo/pull/102",
        };
      }
      if (prNumber === 103) {
        return {
          prNumber: 103,
          state: "open",
          merged: false,
          mergedAt: null,
          headSha: "sha-103",
          branchName: "feat/pr-103",
          prUrl: "https://github.com/acme/demo/pull/103",
        };
      }
      throw new Error(
        "upstream failed:\nBearer ghp_supersecret\nPRIVATE-TOKEN: glpat_secret99\ntoken gto_secret42"
      );
    });

    const result = await reconcileStaleOpenPrLinks(env, {
      projectId: project.id,
      minAgeSeconds: 3600,
      limit: 50,
      now: baseNow,
      vcsClient: client,
    });

    expect(result.dryRun).toBe(false);
    expect(result.scanned).toBe(4);
    expect(result.merged).toBe(1);
    expect(result.closed).toBe(1);
    expect(result.stillOpen).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.errors).toBe(1);

    const errEntry = result.items.find((i) => i.prNumber === 104);
    expect(errEntry?.outcome).toBe("error");
    expect(errEntry?.prState).toBeNull();
    expect(errEntry?.error).toContain("Bearer [REDACTED]");
    expect(errEntry?.error).toContain("PRIVATE-TOKEN: [REDACTED]");
    expect(errEntry?.error).toContain("token [REDACTED]");
    expect(errEntry?.error).not.toContain("ghp_supersecret");
    expect(errEntry?.error).not.toContain("glpat_secret99");
    expect(errEntry?.error).not.toContain("gto_secret42");

    expect((await getWorkItemById(env.DB, mergedItem.id)).status).toBe("done");
    expect((await getWorkItemById(env.DB, downstreamItem.id)).status).toBe("ready");
    expect((await getWorkItemById(env.DB, closedItem.id)).status).toBe("in_review");

    const mergedLink = PullRequestLinkRowSchema.parse(
      await env.DB.prepare("SELECT * FROM pull_request_links WHERE repo_id = ? AND pr_number = 101")
        .bind(repo.id)
        .first()
    );
    expect(mergedLink.pr_state).toBe("merged");

    const closedLink = PullRequestLinkRowSchema.parse(
      await env.DB.prepare("SELECT * FROM pull_request_links WHERE repo_id = ? AND pr_number = 102")
        .bind(repo.id)
        .first()
    );
    expect(closedLink.pr_state).toBe("closed");

    const openLink = PullRequestLinkRowSchema.parse(
      await env.DB.prepare("SELECT * FROM pull_request_links WHERE id = ?")
        .bind(openLinkId)
        .first()
    );
    expect(openLink.pr_state).toBe("open");
    expect(openLink.last_synced_at).toBe(baseNow.toISOString());

    const events = await env.DB.prepare(
      "SELECT event_type, work_item_id FROM project_events WHERE project_id = ? AND event_type = 'pr_event'"
    )
      .bind(project.id)
      .all<{ event_type: string; work_item_id: string }>();
    const eventItemIds = events.results.map((r) => r.work_item_id);
    expect(eventItemIds).toContain(mergedItem.id);
    expect(eventItemIds).toContain(closedItem.id);

    const rerun = await reconcileStaleOpenPrLinks(env, {
      projectId: project.id,
      minAgeSeconds: 0,
      now: baseNow,
      vcsClient: makeMockVcsClient(async ({ prNumber }) => ({
        prNumber,
        state: "open",
        merged: false,
        mergedAt: null,
        headSha: `sha-${prNumber}`,
        branchName: `feat/pr-${prNumber}`,
        prUrl: `https://github.com/acme/demo/pull/${prNumber}`,
      })),
    });
    expect(rerun.items.map((i) => i.prNumber).sort((a, b) => a - b)).toEqual([103, 104]);
  });

  it("never regresses a concurrently merged link back to closed or open", async () => {
    const project = await seedProject({ key: "GUARD" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "guard",
      installationId: 7,
    });
    await upsertProjectVcsSettings(env, project.id, {
      provider: "github",
      enabled: true,
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const itemA = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Concurrent merge vs closed",
      specMarkdown: "spec",
      acceptanceCriteria: ["stays merged"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });
    const itemB = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Concurrent merge vs open",
      specMarkdown: "spec",
      acceptanceCriteria: ["stays merged"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });

    const linkA = await seedPrLink({
      workItemId: itemA.id,
      repoId: repo.id,
      prNumber: 201,
      lastSyncedAt: staleIso,
    });
    const linkB = await seedPrLink({
      workItemId: itemB.id,
      repoId: repo.id,
      prNumber: 202,
      lastSyncedAt: staleIso,
    });

    const client = makeMockVcsClient(async ({ prNumber }) => {
      const targetId = prNumber === 201 ? linkA : linkB;
      const itemId = prNumber === 201 ? itemA.id : itemB.id;
      await env.DB.prepare("UPDATE pull_request_links SET pr_state = 'merged' WHERE id = ?")
        .bind(targetId)
        .run();
      await stub.markMergedAndUnlock({
        workItemId: itemId,
        prNumber,
        mergedAt: baseNow.toISOString(),
      });
      return {
        prNumber,
        state: prNumber === 201 ? "closed" : "open",
        merged: false,
        mergedAt: null,
        headSha: `sha-stale-${prNumber}`,
        branchName: `feat/pr-${prNumber}`,
        prUrl: `https://github.com/acme/guard/pull/${prNumber}`,
      };
    });

    const result = await reconcileStaleOpenPrLinks(env, {
      projectId: project.id,
      minAgeSeconds: 3600,
      now: baseNow,
      vcsClient: client,
    });

    expect(result.scanned).toBe(2);
    expect(result.skipped).toBe(2);
    expect(result.items.find((i) => i.prNumber === 201)?.reason).toBe("pr_already_merged");
    expect(result.items.find((i) => i.prNumber === 202)?.reason).toBe("pr_state_changed");

    for (const [linkId, itemId] of [
      [linkA, itemA.id],
      [linkB, itemB.id],
    ] as const) {
      const row = PullRequestLinkRowSchema.parse(
        await env.DB.prepare("SELECT * FROM pull_request_links WHERE id = ?").bind(linkId).first()
      );
      expect(row.pr_state).toBe("merged");
      expect((await getWorkItemById(env.DB, itemId)).status).toBe("done");
    }
  });

  it("filters by minAgeSeconds, orders oldest-first with limit, supports dryRun, and skips disabled providers", async () => {
    const project = await seedProject({ key: "FILTER" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "filter",
      installationId: 12,
    });
    await upsertProjectVcsSettings(env, project.id, {
      provider: "github",
      enabled: true,
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const oldest = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Oldest",
      specMarkdown: "spec",
      acceptanceCriteria: ["oldest"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });
    const middle = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Middle",
      specMarkdown: "spec",
      acceptanceCriteria: ["middle"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });
    const fresh = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Fresh",
      specMarkdown: "spec",
      acceptanceCriteria: ["fresh"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });

    await seedPrLink({ workItemId: oldest.id, repoId: repo.id, prNumber: 301, lastSyncedAt: olderStaleIso });
    await seedPrLink({ workItemId: middle.id, repoId: repo.id, prNumber: 302, lastSyncedAt: staleIso });
    await seedPrLink({ workItemId: fresh.id, repoId: repo.id, prNumber: 303, lastSyncedAt: freshIso });

    const seenPrs: number[] = [];
    const client = makeMockVcsClient(async ({ prNumber }) => {
      seenPrs.push(prNumber);
      const state = prNumber === 301 ? "merged" : prNumber === 302 ? "closed" : "open";
      return {
        prNumber,
        state,
        merged: state === "merged",
        mergedAt: state === "merged" ? baseNow.toISOString() : null,
        headSha: `sha-${prNumber}`,
        branchName: `feat/pr-${prNumber}`,
        prUrl: `https://github.com/acme/filter/pull/${prNumber}`,
      };
    });

    const limited = await reconcileStaleOpenPrLinks(env, {
      projectId: project.id,
      minAgeSeconds: 3600,
      limit: 1,
      dryRun: true,
      now: baseNow,
      vcsClient: client,
    });
    expect(seenPrs).toEqual([301]);
    expect(limited.scanned).toBe(1);
    expect(limited.merged).toBe(1);
    expect(limited.items[0]?.reason).toBe("dry_run");
    expect(limited.items[0]?.itemKey).toBe(oldest.itemKey);
    expect(limited.items[0]?.workItemId).toBe(oldest.id);

    const dryRunAll = await reconcileStaleOpenPrLinks(env, {
      projectId: project.id,
      minAgeSeconds: 0,
      limit: 10,
      dryRun: true,
      now: baseNow,
      vcsClient: client,
    });
    expect(dryRunAll.dryRun).toBe(true);
    expect(dryRunAll.scanned).toBe(3);
    expect(dryRunAll.merged).toBe(1);
    expect(dryRunAll.closed).toBe(1);
    expect(dryRunAll.stillOpen).toBe(1);

    expect((await getWorkItemById(env.DB, oldest.id)).status).toBe("ready");
    const statesAfterDryRun = await env.DB.prepare(
      "SELECT pr_number, pr_state, last_synced_at FROM pull_request_links WHERE repo_id = ? ORDER BY pr_number"
    )
      .bind(repo.id)
      .all<{ pr_number: number; pr_state: string; last_synced_at: string }>();
    expect(statesAfterDryRun.results).toEqual([
      { pr_number: 301, pr_state: "open", last_synced_at: olderStaleIso },
      { pr_number: 302, pr_state: "open", last_synced_at: staleIso },
      { pr_number: 303, pr_state: "open", last_synced_at: freshIso },
    ]);
    const eventsAfterDryRun = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM project_events WHERE project_id = ? AND event_type = 'pr_event'"
    )
      .bind(project.id)
      .first<{ cnt: number }>();
    expect(eventsAfterDryRun?.cnt).toBe(0);

    await upsertProjectVcsSettings(env, project.id, {
      provider: "github",
      enabled: false,
    });
    const skipped = await reconcileStaleOpenPrLinks(env, {
      projectId: project.id,
      minAgeSeconds: 3600,
      now: baseNow,
      vcsClient: client,
    });
    expect(skipped.scanned).toBe(2);
    expect(skipped.skipped).toBe(2);
    expect(skipped.items.every((i) => i.reason === "vcs_provider_disabled")).toBe(true);
  });
});

describe("reconcile itemKey", () => {
  it("accepts a null itemKey when the joined work item row is gone", () => {
    const parsed = ReconcileStalePrsResultSchema.parse({
      dryRun: true,
      scanned: 1,
      merged: 0,
      closed: 0,
      stillOpen: 0,
      skipped: 1,
      errors: 0,
      items: [
        {
          projectId: "project-1",
          repoId: "repo-1",
          provider: "github",
          owner: "acme",
          repo: "demo",
          prNumber: 9,
          workItemId: "missing-work-item",
          itemKey: null,
          prState: null,
          outcome: "skipped",
          reason: "vcs_provider_disabled",
        },
      ],
    });
    expect(parsed.items[0]?.itemKey).toBeNull();
    expect(parsed.items[0]?.workItemId).toBe("missing-work-item");
  });

  it("maps a missing or blank joined work item key to null", () => {
    expect(reconcileJoinedItemKey(null)).toBeNull();
    expect(reconcileJoinedItemKey(undefined)).toBeNull();
    expect(reconcileJoinedItemKey("")).toBeNull();
    expect(reconcileJoinedItemKey("CORE-9")).toBe("CORE-9");
  });
});

describe("reconcile-prs REST endpoint and scheduled handler", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces projects:write scope, 404 on unknown project, validation, and empty/valid bodies", async () => {
    const project = await seedProject({ key: "APIREC" });
    const reader = await seedActor({
      displayName: "Reader",
      role: "builder_agent",
      scopes: ["projects:read"],
    });
    const writer = await seedActor({
      displayName: "Writer",
      role: "human",
      scopes: ["projects:write"],
    });

    const forbidden = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/reconcile-prs`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${reader.token}` },
      }
    );
    expect(forbidden.status).toBe(403);

    const notFound = await SELF.fetch(
      "https://example.com/api/v1/projects/nonexistent/vcs/reconcile-prs",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${writer.token}` },
      }
    );
    expect(notFound.status).toBe(404);

    const invalidAge = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/reconcile-prs`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writer.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ minAgeSeconds: -1 }),
      }
    );
    expect(invalidAge.status).toBe(400);

    const invalidLimit = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/reconcile-prs`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writer.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ limit: 500 }),
      }
    );
    expect(invalidLimit.status).toBe(400);

    const emptyOk = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/reconcile-prs`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${writer.token}` },
      }
    );
    expect(emptyOk.status).toBe(200);
    expect(ReconcileStalePrsResultSchema.parse(await emptyOk.json())).toEqual({
      dryRun: false,
      scanned: 0,
      merged: 0,
      closed: 0,
      stillOpen: 0,
      skipped: 0,
      errors: 0,
      items: [],
    });

    const dryRunOk = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/reconcile-prs`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${writer.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ minAgeSeconds: 0, limit: 10, dryRun: true }),
      }
    );
    expect(dryRunOk.status).toBe(200);
    expect(ReconcileStalePrsResultSchema.parse(await dryRunOk.json())).toEqual({
      dryRun: true,
      scanned: 0,
      merged: 0,
      closed: 0,
      stillOpen: 0,
      skipped: 0,
      errors: 0,
      items: [],
    });
  });

  it("runs reconcileStaleOpenPrLinks in worker.scheduled via waitUntil and logs completion", async () => {
    await env.DB.prepare("DELETE FROM pull_request_links").run();
    const project = await seedProject({ key: "CRON" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "cron-repo",
      installationId: 9,
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Cron stale link",
      specMarkdown: "spec",
      acceptanceCriteria: ["cron"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });
    await seedPrLink({
      workItemId: item.id,
      repoId: repo.id,
      prNumber: 401,
      lastSyncedAt: "2020-01-01T00:00:00.000Z",
    });
    const freshItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "Fresh cron link",
      specMarkdown: "spec",
      acceptanceCriteria: ["fresh"],
      targetRepoId: repo.id,
      createdBy: "seed",
    });
    await seedPrLink({
      workItemId: freshItem.id,
      repoId: repo.id,
      prNumber: 402,
      lastSyncedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    });

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const controller = createScheduledController({
      cron: "0 * * * *",
      scheduledTime: Date.parse("2026-12-26T09:00:00.000Z"),
    });
    const ctx = createExecutionContext();

    worker.scheduled(controller, env, ctx);
    await waitOnExecutionContext(ctx);

    const logLines = infoSpy.mock.calls.map((args) => String(args[0]));
    const completionLine = logLines.find((line) =>
      line.includes("vcs_stale_pr_reconcile_cron_completed")
    );
    expect(completionLine).toBeDefined();
    const parsed = z
      .object({
        event: z.literal("vcs_stale_pr_reconcile_cron_completed"),
        cron: z.literal("0 * * * *"),
        scanned: z.number(),
        skipped: z.number(),
      })
      .parse(JSON.parse(completionLine ?? "{}"));
    expect(parsed.scanned).toBe(1);
    expect(parsed.skipped).toBe(1);
  });
});

describe("GET /vcs/webhook-deliveries", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  async function insertDelivery(input: {
    projectId: string;
    provider: string;
    deliveryId: string;
    eventType: string;
    receivedAt: string;
  }) {
    await env.DB.prepare(
      `INSERT INTO vcs_webhook_deliveries (project_id, provider, delivery_id, event_type, received_at)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(input.projectId, input.provider, input.deliveryId, input.eventType, input.receivedAt)
      .run();
  }

  it("requires projects:read, rejects a bad limit, and returns one project's deliveries newest-first", async () => {
    const project = await seedProject({ key: "HOOKS" });
    const other = await seedProject({ key: "OTHER" });
    const reader = await seedActor({
      displayName: "Reader",
      role: "builder_agent",
      scopes: ["projects:read"],
    });
    const writer = await seedActor({
      displayName: "Writer",
      role: "human",
      scopes: ["projects:write"],
    });

    const forbidden = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/webhook-deliveries`,
      { headers: { Authorization: `Bearer ${writer.token}` } }
    );
    expect(forbidden.status).toBe(403);

    const missing = await SELF.fetch(
      "https://example.com/api/v1/projects/missing-project/vcs/webhook-deliveries",
      { headers: { Authorization: `Bearer ${reader.token}` } }
    );
    expect(missing.status).toBe(404);

    for (const limit of ["0", "51", "nope"]) {
      const bad = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/vcs/webhook-deliveries?limit=${limit}`,
        { headers: { Authorization: `Bearer ${reader.token}` } }
      );
      expect(bad.status).toBe(400);
    }

    const empty = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/webhook-deliveries`,
      { headers: { Authorization: `Bearer ${reader.token}` } }
    );
    expect(empty.status).toBe(200);
    expect(VcsWebhookDeliveriesResponseSchema.parse(await empty.json())).toEqual({
      deliveries: [],
    });

    await insertDelivery({
      projectId: project.id,
      provider: "github",
      deliveryId: "drop-me",
      eventType: "push",
      receivedAt: "2026-01-01T00:00:00.000Z",
    });
    for (let index = 0; index < 17; index += 1) {
      await insertDelivery({
        projectId: project.id,
        provider: "gitlab",
        deliveryId: `mid-${String(index).padStart(2, "0")}`,
        eventType: "merge_request",
        receivedAt: `2026-01-02T00:${String(index).padStart(2, "0")}:00.000Z`,
      });
    }
    await insertDelivery({
      projectId: project.id,
      provider: "gitea",
      deliveryId: "m-b",
      eventType: "pull_request",
      receivedAt: "2026-02-01T00:00:00.000Z",
    });
    await insertDelivery({
      projectId: project.id,
      provider: "gitea",
      deliveryId: "m-a",
      eventType: "pull_request",
      receivedAt: "2026-02-01T00:00:00.000Z",
    });
    await insertDelivery({
      projectId: project.id,
      provider: "forgejo",
      deliveryId: "newest",
      eventType: "status",
      receivedAt: "2026-03-01T00:00:00.000Z",
    });
    await insertDelivery({
      projectId: other.id,
      provider: "github",
      deliveryId: "other-new",
      eventType: "push",
      receivedAt: "2026-04-01T00:00:00.000Z",
    });

    const listed = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/webhook-deliveries`,
      { headers: { Authorization: `Bearer ${reader.token}` } }
    );
    expect(listed.status).toBe(200);
    const body = VcsWebhookDeliveriesResponseSchema.parse(await listed.json());
    expect(body.deliveries).toHaveLength(20);
    expect(body.deliveries.map((row) => row.deliveryId)).toEqual([
      "newest",
      "m-a",
      "m-b",
      ...Array.from({ length: 17 }, (_, index) => `mid-${String(16 - index).padStart(2, "0")}`),
    ]);
    expect(body.deliveries[0]).toEqual({
      provider: "forgejo",
      deliveryId: "newest",
      eventType: "status",
      receivedAt: "2026-03-01T00:00:00.000Z",
    });
    for (const row of body.deliveries) {
      expect(Object.keys(row).sort()).toEqual([
        "deliveryId",
        "eventType",
        "provider",
        "receivedAt",
      ]);
      expect(JSON.stringify(row)).not.toContain("other-new");
      expect(JSON.stringify(row)).not.toContain("workItem");
    }
    expect(body.deliveries.some((row) => row.deliveryId === "drop-me")).toBe(false);

    const limited = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/vcs/webhook-deliveries?limit=1`,
      { headers: { Authorization: `Bearer ${reader.token}` } }
    );
    expect(VcsWebhookDeliveriesResponseSchema.parse(await limited.json()).deliveries).toEqual([
      {
        provider: "forgejo",
        deliveryId: "newest",
        eventType: "status",
        receivedAt: "2026-03-01T00:00:00.000Z",
      },
    ]);
  });
});
