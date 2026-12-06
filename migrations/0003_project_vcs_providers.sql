CREATE TABLE project_vcs_integrations (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (length(provider) > 0),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  config_json TEXT NOT NULL DEFAULT '{}',
  secrets_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE vcs_webhook_deliveries (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (length(provider) > 0),
  delivery_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (project_id, provider, delivery_id)
);

CREATE INDEX idx_vcs_webhook_deliveries_received
  ON vcs_webhook_deliveries(received_at DESC);

ALTER TABLE project_repositories
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'github';

CREATE UNIQUE INDEX idx_project_repositories_provider_owner_repo_ci
  ON project_repositories(provider, LOWER(github_owner), LOWER(github_repo));
