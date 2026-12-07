CREATE TABLE _mig0004_work_item_repos (
  work_item_id TEXT PRIMARY KEY,
  target_repo_id TEXT NOT NULL
);

INSERT INTO _mig0004_work_item_repos (work_item_id, target_repo_id)
SELECT id, target_repo_id
FROM work_items
WHERE target_repo_id IS NOT NULL;

UPDATE work_items
SET target_repo_id = NULL
WHERE target_repo_id IS NOT NULL;

CREATE TABLE _mig0004_pull_request_links (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  pr_url TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  pr_state TEXT NOT NULL,
  ci_status TEXT NOT NULL,
  verification_r2_key TEXT,
  last_synced_at TEXT NOT NULL
);

INSERT INTO _mig0004_pull_request_links (
  id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
  pr_state, ci_status, verification_r2_key, last_synced_at
)
SELECT
  id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
  pr_state, ci_status, verification_r2_key, last_synced_at
FROM pull_request_links;

DELETE FROM pull_request_links;

CREATE TABLE project_repositories_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'github',
  github_owner TEXT NOT NULL,
  github_repo TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  installation_id INTEGER NOT NULL DEFAULT 0,
  auto_merge_enabled INTEGER NOT NULL DEFAULT 0
);

INSERT INTO project_repositories_new (
  id, project_id, provider, github_owner, github_repo, default_branch, installation_id, auto_merge_enabled
)
SELECT
  id, project_id, provider, github_owner, github_repo, default_branch, installation_id, auto_merge_enabled
FROM project_repositories;

DROP TABLE project_repositories;

ALTER TABLE project_repositories_new RENAME TO project_repositories;

CREATE UNIQUE INDEX idx_project_repositories_provider_owner_repo_ci
  ON project_repositories(provider, LOWER(github_owner), LOWER(github_repo));

UPDATE work_items
SET target_repo_id = (
  SELECT target_repo_id
  FROM _mig0004_work_item_repos
  WHERE _mig0004_work_item_repos.work_item_id = work_items.id
)
WHERE id IN (SELECT work_item_id FROM _mig0004_work_item_repos);

INSERT INTO pull_request_links (
  id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
  pr_state, ci_status, verification_r2_key, last_synced_at
)
SELECT
  id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
  pr_state, ci_status, verification_r2_key, last_synced_at
FROM _mig0004_pull_request_links;

DROP TABLE _mig0004_pull_request_links;
DROP TABLE _mig0004_work_item_repos;
