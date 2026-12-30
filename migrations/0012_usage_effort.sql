ALTER TABLE agent_usage_events ADD COLUMN effort TEXT;

CREATE INDEX idx_agent_usage_events_project_model
  ON agent_usage_events(project_id, runtime, model, effort);
