CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  default_budget_json TEXT NOT NULL,
  trust_boundary_globs_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE project_repositories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  github_owner TEXT NOT NULL,
  github_repo TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  installation_id INTEGER NOT NULL,
  auto_merge_enabled INTEGER NOT NULL DEFAULT 0,
  UNIQUE(github_owner, github_repo)
);

CREATE TABLE work_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_key TEXT NOT NULL UNIQUE,
  parent_id TEXT REFERENCES work_items(id) ON DELETE SET NULL,
  type TEXT NOT NULL CHECK (type IN ('epic', 'feature', 'bug', 'chore', 'spike')),
  title TEXT NOT NULL,
  spec_markdown TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 2,
  target_repo_id TEXT REFERENCES project_repositories(id),
  labels_json TEXT NOT NULL DEFAULT '[]',
  budget_json TEXT NOT NULL,
  attempts_used INTEGER NOT NULL DEFAULT 0,
  fix_rounds_used INTEGER NOT NULL DEFAULT 0,
  turns_used INTEGER NOT NULL DEFAULT 0,
  cost_usd_used REAL NOT NULL DEFAULT 0.0,
  active_lease_actor_id TEXT,
  active_fencing_token INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_work_items_ready ON work_items(project_id, status, priority, created_at);

CREATE TABLE work_item_dependencies (
  blocker_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id),
  CHECK (blocker_id != blocked_id)
);

CREATE INDEX idx_deps_blocked ON work_item_dependencies(blocked_id);
CREATE INDEX idx_deps_blocker ON work_item_dependencies(blocker_id);

CREATE TABLE agent_checkpoints (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  fencing_token INTEGER NOT NULL,
  actor_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  decisions_json TEXT NOT NULL DEFAULT '[]',
  files_touched_json TEXT NOT NULL DEFAULT '[]',
  git_branch TEXT,
  git_head_sha TEXT,
  next_step TEXT NOT NULL,
  turns_used_delta INTEGER NOT NULL DEFAULT 0,
  cost_usd_delta REAL NOT NULL DEFAULT 0.0,
  artifact_r2_key TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_checkpoints_item ON agent_checkpoints(work_item_id, created_at DESC);

CREATE TABLE pull_request_links (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES project_repositories(id) ON DELETE CASCADE,
  pr_number INTEGER NOT NULL,
  pr_url TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  pr_state TEXT NOT NULL CHECK (pr_state IN ('open', 'closed', 'merged')),
  ci_status TEXT NOT NULL DEFAULT 'pending' CHECK (ci_status IN ('pending', 'success', 'failure')),
  verification_r2_key TEXT,
  last_synced_at TEXT NOT NULL,
  UNIQUE(repo_id, pr_number)
);

CREATE INDEX idx_pr_links_work_item ON pull_request_links(work_item_id);

CREATE TABLE review_findings (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('approved', 'changes_requested', 'comment')),
  file_path TEXT,
  line_number INTEGER,
  severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
  body TEXT NOT NULL,
  is_resolved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_review_findings_work_item ON review_findings(work_item_id, created_at DESC);

CREATE TABLE approval_gates (
  id TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
  gate_type TEXT NOT NULL CHECK (gate_type IN ('trust_boundary', 'budget_override', 'production_action', 'pr_merge')),
  reason TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by TEXT,
  decision_note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE INDEX idx_approval_gates_work_item ON approval_gates(work_item_id, status);

CREATE TABLE github_webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE actors (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('human', 'builder_agent', 'reviewer_agent', 'triage_agent', 'system')),
  token_hash TEXT UNIQUE,
  scopes_json TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
