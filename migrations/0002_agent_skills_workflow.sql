ALTER TABLE work_items ADD COLUMN lane TEXT;
ALTER TABLE work_items ADD COLUMN is_brief INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_items ADD COLUMN external_wait_json TEXT;
CREATE INDEX idx_work_items_lane ON work_items(project_id, lane, status);

CREATE TABLE review_verdicts (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  focus TEXT NOT NULL DEFAULT 'code',
  is_advisory INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'block', 'error')),
  reviewed_sha TEXT NOT NULL,
  base_sha TEXT,
  frozen_default_sha TEXT,
  provider TEXT,
  model TEXT,
  summary TEXT NOT NULL DEFAULT '',
  error_message TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_review_verdicts_work_item ON review_verdicts(work_item_id, created_at DESC);

ALTER TABLE review_findings ADD COLUMN verdict_id TEXT REFERENCES review_verdicts(id) ON DELETE SET NULL;
ALTER TABLE review_findings ADD COLUMN rule_name TEXT;

CREATE TABLE work_item_media (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  label TEXT NOT NULL,
  pair_group TEXT,
  pair_role TEXT CHECK (pair_role IN ('before', 'after')),
  r2_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_work_item_media_item ON work_item_media(work_item_id, created_at DESC);

CREATE TABLE project_events (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  lane TEXT,
  source TEXT NOT NULL,
  work_item_id TEXT,
  event_type TEXT NOT NULL,
  event_line TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, seq)
);
CREATE INDEX idx_project_events_lane ON project_events(project_id, lane, seq);

CREATE TABLE role_cursors (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, role_id)
);

CREATE TABLE role_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_role TEXT NOT NULL,
  to_role TEXT NOT NULL,
  lane TEXT,
  work_item_id TEXT,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'seen', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_role_messages_inbox ON role_messages(project_id, to_role, status, created_at DESC);
