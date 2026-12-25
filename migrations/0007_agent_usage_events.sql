CREATE TABLE agent_usage_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('human', 'builder_agent', 'reviewer_agent', 'triage_agent', 'system')),
  runtime TEXT NOT NULL,
  model TEXT,
  review_focus TEXT,
  turns_delta INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd_delta REAL NOT NULL DEFAULT 0.0,
  cost_source TEXT NOT NULL CHECK (cost_source IN ('reported', 'estimated', 'unpriced')),
  source TEXT NOT NULL CHECK (source IN ('daemon', 'checkpoint')),
  created_at TEXT NOT NULL,
  UNIQUE (work_item_id, run_id)
);

CREATE INDEX idx_agent_usage_events_project_created
  ON agent_usage_events(project_id, created_at DESC);

CREATE INDEX idx_agent_usage_events_work_item
  ON agent_usage_events(work_item_id);
