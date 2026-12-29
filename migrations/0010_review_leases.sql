CREATE TABLE IF NOT EXISTS review_leases (
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  focus TEXT NOT NULL,
  reviewed_sha TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (work_item_id, focus, reviewed_sha)
);

CREATE INDEX IF NOT EXISTS idx_review_leases_project_expiry
  ON review_leases(project_id, expires_at_ms);

CREATE INDEX IF NOT EXISTS idx_review_leases_work_item_expiry
  ON review_leases(work_item_id, expires_at_ms);
