CREATE INDEX IF NOT EXISTS idx_project_events_project_work_item_seq
  ON project_events(project_id, work_item_id, seq DESC);

CREATE INDEX IF NOT EXISTS idx_role_messages_project_work_item_created
  ON role_messages(project_id, work_item_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pull_request_links_repo_head_sha
  ON pull_request_links(repo_id, head_sha);

CREATE INDEX IF NOT EXISTS idx_review_verdicts_item_focus_sha
  ON review_verdicts(work_item_id, focus, reviewed_sha);

CREATE INDEX IF NOT EXISTS idx_work_items_parent_id
  ON work_items(parent_id);

CREATE INDEX IF NOT EXISTS idx_project_repositories_project_id
  ON project_repositories(project_id);

DROP INDEX IF EXISTS idx_worker_device_enrollments_user_code;

-- Note: github_webhook_deliveries (from 0001_initial.sql) is unused in application code; left intact to avoid a destructive drop.
