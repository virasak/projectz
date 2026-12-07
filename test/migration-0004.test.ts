import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const WorkItemRepoRowSchema = z.object({
  id: z.string(),
  target_repo_id: z.string().nullable(),
});

const PullRequestLinkRowSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  repo_id: z.string(),
  pr_number: z.number(),
  pr_url: z.string(),
  branch_name: z.string(),
  head_sha: z.string(),
  pr_state: z.string(),
  ci_status: z.string(),
  verification_r2_key: z.string().nullable(),
  last_synced_at: z.string(),
});

const SqliteMasterNameSchema = z.object({
  name: z.string(),
});

const ProjectRepoRowSchema = z.object({
  id: z.string(),
  provider: z.string(),
  github_owner: z.string(),
  github_repo: z.string(),
});

describe("migration 0004_multi_git_providers", () => {
  it("preserves work_items and pull_request_links without foreign key violations", async () => {
    const migrations = env.TEST_MIGRATIONS ?? [];
    const pre0004 = migrations.filter((migration) => migration.name < "0004_");
    const mig0004 = migrations.filter((migration) => migration.name.startsWith("0004_"));

    expect(pre0004.length).toBeGreaterThan(0);
    expect(mig0004).toHaveLength(1);

    await applyD1Migrations(env.DB, pre0004);

    const projectId = "proj-mig0004";
    const repoId = "repo-mig0004-gh";
    const itemWithRepoId = "wi-mig0004-1";
    const itemWithoutRepoId = "wi-mig0004-2";
    const prLinkSeed = {
      id: "prl-mig0004-1",
      work_item_id: itemWithRepoId,
      repo_id: repoId,
      pr_number: 42,
      pr_url: "https://github.com/acme/app/pull/42",
      branch_name: "feat/multi-provider",
      head_sha: "abc123def456",
      pr_state: "open",
      ci_status: "success",
      verification_r2_key: "verifications/wi-mig0004-1/42.json",
      last_synced_at: "2026-01-02T00:00:00.000Z",
    };

    const now = "2026-01-01T00:00:00.000Z";

    await env.DB.prepare(
      `INSERT INTO projects (
        id, key, name, description, default_budget_json, trust_boundary_globs_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(projectId, "MIG4", "Migration 0004 Project", "", "{}", "[]", now, now)
      .run();

    await env.DB.prepare(
      `INSERT INTO project_repositories (
        id, project_id, provider, github_owner, github_repo, default_branch, installation_id, auto_merge_enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(repoId, projectId, "github", "acme", "app", "main", 1001, 0)
      .run();

    await env.DB.prepare(
      `INSERT INTO work_items (
        id, project_id, item_key, type, title, spec_markdown, acceptance_criteria_json,
        status, target_repo_id, budget_json, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        itemWithRepoId,
        projectId,
        "MIG4-1",
        "feature",
        "Item with target repo",
        "Spec 1",
        "[]",
        "ready",
        repoId,
        "{}",
        "human-1",
        now,
        now
      )
      .run();

    await env.DB.prepare(
      `INSERT INTO work_items (
        id, project_id, item_key, type, title, spec_markdown, acceptance_criteria_json,
        status, target_repo_id, budget_json, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        itemWithoutRepoId,
        projectId,
        "MIG4-2",
        "chore",
        "Item without target repo",
        "Spec 2",
        "[]",
        "ready",
        null,
        "{}",
        "human-1",
        now,
        now
      )
      .run();

    await env.DB.prepare(
      `INSERT INTO pull_request_links (
        id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
        pr_state, ci_status, verification_r2_key, last_synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        prLinkSeed.id,
        prLinkSeed.work_item_id,
        prLinkSeed.repo_id,
        prLinkSeed.pr_number,
        prLinkSeed.pr_url,
        prLinkSeed.branch_name,
        prLinkSeed.head_sha,
        prLinkSeed.pr_state,
        prLinkSeed.ci_status,
        prLinkSeed.verification_r2_key,
        prLinkSeed.last_synced_at
      )
      .run();

    await applyD1Migrations(env.DB, mig0004);

    const workItemRowsResult = await env.DB.prepare(
      "SELECT id, target_repo_id FROM work_items WHERE project_id = ? ORDER BY id ASC"
    )
      .bind(projectId)
      .all();
    const workItemRows = z.array(WorkItemRepoRowSchema).parse(workItemRowsResult.results);
    expect(workItemRows).toEqual([
      { id: itemWithRepoId, target_repo_id: repoId },
      { id: itemWithoutRepoId, target_repo_id: null },
    ]);

    const prLinkRowsResult = await env.DB.prepare(
      `SELECT id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
        pr_state, ci_status, verification_r2_key, last_synced_at
      FROM pull_request_links
      WHERE id = ?`
    )
      .bind(prLinkSeed.id)
      .all();
    const prLinkRows = z.array(PullRequestLinkRowSchema).parse(prLinkRowsResult.results);
    expect(prLinkRows).toEqual([prLinkSeed]);

    const fkCheckResult = await env.DB.prepare("PRAGMA foreign_key_check").all();
    const fkViolations = z.array(z.unknown()).parse(fkCheckResult.results);
    expect(fkViolations).toEqual([]);

    const tempTablesResult = await env.DB.prepare(
      `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN ('_mig0004_work_item_repos', '_mig0004_pull_request_links')`
    ).all();
    const tempTables = z.array(SqliteMasterNameSchema).parse(tempTablesResult.results);
    expect(tempTables).toEqual([]);

    await env.DB.prepare(
      `INSERT INTO project_repositories (
        id, project_id, provider, github_owner, github_repo, default_branch, installation_id, auto_merge_enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind("repo-mig0004-gl", projectId, "gitlab", "acme", "app", "main", 0, 0)
      .run();

    const reposResult = await env.DB.prepare(
      "SELECT id, provider, github_owner, github_repo FROM project_repositories WHERE project_id = ? ORDER BY provider ASC"
    )
      .bind(projectId)
      .all();
    const repos = z.array(ProjectRepoRowSchema).parse(reposResult.results);
    expect(repos).toEqual([
      { id: repoId, provider: "github", github_owner: "acme", github_repo: "app" },
      { id: "repo-mig0004-gl", provider: "gitlab", github_owner: "acme", github_repo: "app" },
    ]);

    await expect(
      env.DB.prepare(
        `INSERT INTO project_repositories (
          id, project_id, provider, github_owner, github_repo, default_branch, installation_id, auto_merge_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind("repo-mig0004-dup", projectId, "github", "Acme", "App", "main", 1002, 0)
        .run()
    ).rejects.toThrow(/constraint/i);
  });
});
