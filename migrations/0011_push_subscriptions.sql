CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  project_id TEXT,
  endpoint TEXT NOT NULL,
  endpoint_host TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device_label TEXT NOT NULL,
  categories_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_sent_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (actor_id, endpoint),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_actor_enabled
  ON push_subscriptions(actor_id, enabled);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_project_enabled
  ON push_subscriptions(project_id, enabled);
