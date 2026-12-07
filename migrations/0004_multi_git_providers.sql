PRAGMA defer_foreign_keys = ON;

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
