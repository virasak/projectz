import { PragmaColumnRowSchema } from "./types";

export function initializeProjectCoordinatorSchema(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS work_item_state (
      work_item_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 2,
      budget_json TEXT NOT NULL,
      attempts_used INTEGER NOT NULL DEFAULT 0,
      fix_rounds_used INTEGER NOT NULL DEFAULT 0,
      turns_used INTEGER NOT NULL DEFAULT 0,
      cost_usd_used REAL NOT NULL DEFAULT 0.0,
      active_lease_actor_id TEXT,
      active_fencing_token INTEGER NOT NULL DEFAULT 0,
      lease_expires_at INTEGER,
      last_builder_actor_id TEXT,
      trust_boundary_globs_json TEXT NOT NULL DEFAULT '[]',
      snapshot_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_do_lease_expiry
      ON work_item_state(lease_expires_at)
      WHERE lease_expires_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS dag_edges (
      blocker_id TEXT NOT NULL,
      blocked_id TEXT NOT NULL,
      PRIMARY KEY (blocker_id, blocked_id)
    );

    CREATE TABLE IF NOT EXISTS counters (
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worker_clients (
      client_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_display_name TEXT NOT NULL,
      client_name TEXT NOT NULL,
      hostname TEXT NOT NULL,
      lane TEXT,
      runtime TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      max_concurrency INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      active_jobs_json TEXT NOT NULL DEFAULT '[]',
      completed_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      version TEXT,
      connected_at TEXT NOT NULL,
      last_heartbeat_at TEXT NOT NULL,
      last_heartbeat_ms INTEGER NOT NULL,
      disconnected_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_do_worker_clients_project_status
      ON worker_clients(project_id, status);

    CREATE INDEX IF NOT EXISTS idx_do_worker_clients_heartbeat
      ON worker_clients(last_heartbeat_ms)
      WHERE status != 'disconnected';

    CREATE TABLE IF NOT EXISTS worker_job_stops (
      client_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      client_name TEXT NOT NULL,
      work_item_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      reason TEXT,
      lane TEXT,
      requested_at TEXT NOT NULL,
      PRIMARY KEY (client_id, run_id)
    );

    CREATE TABLE IF NOT EXISTS worker_dispatch_state (
      project_id TEXT PRIMARY KEY,
      paused INTEGER NOT NULL DEFAULT 0,
      paused_at TEXT,
      paused_by TEXT,
      paused_reason TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS review_leases (
      work_item_id TEXT NOT NULL,
      focus TEXT NOT NULL,
      reviewed_sha TEXT NOT NULL,
      lease_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (work_item_id, focus, reviewed_sha)
    );

    CREATE INDEX IF NOT EXISTS idx_do_review_leases_expiry
      ON review_leases(expires_at_ms);

    CREATE INDEX IF NOT EXISTS idx_do_review_leases_lease_id
      ON review_leases(lease_id);

    CREATE TABLE IF NOT EXISTS worker_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      client_name TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      level TEXT NOT NULL,
      stream TEXT NOT NULL,
      event TEXT NOT NULL,
      message TEXT NOT NULL,
      work_item_id TEXT,
      item_key TEXT,
      run_id TEXT,
      details_json TEXT,
      timestamp TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_do_worker_logs_client_id
      ON worker_logs(client_id, id DESC);

    CREATE INDEX IF NOT EXISTS idx_do_worker_logs_work_item_id
      ON worker_logs(work_item_id, id DESC)
      WHERE work_item_id IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_do_worker_logs_kind_level_id
      ON worker_logs(kind, level, id DESC);

    CREATE TABLE IF NOT EXISTS agent_usage_events (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      work_item_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      role TEXT NOT NULL,
      runtime TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      review_focus TEXT,
      turns_delta INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd_delta REAL NOT NULL DEFAULT 0.0,
      cost_source TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (work_item_id, run_id)
    );

    CREATE INDEX IF NOT EXISTS idx_do_agent_usage_events_work_item
      ON agent_usage_events(work_item_id);

    CREATE TABLE IF NOT EXISTS d1_sync_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_item_id TEXT,
      statements_json TEXT NOT NULL,
      broadcast_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at_ms INTEGER NOT NULL,
      last_error TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_do_d1_sync_outbox_next_retry
      ON d1_sync_outbox(next_retry_at_ms, id);

    CREATE TABLE IF NOT EXISTS d1_sync_outbox_dead_letter (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_outbox_id INTEGER NOT NULL,
      work_item_id TEXT,
      statements_json TEXT NOT NULL,
      broadcast_json TEXT,
      attempts INTEGER NOT NULL,
      reason TEXT NOT NULL,
      last_error TEXT NOT NULL,
      created_at TEXT NOT NULL,
      dead_lettered_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_do_d1_sync_outbox_dead_letter_at
      ON d1_sync_outbox_dead_letter(dead_lettered_at);

    CREATE TABLE IF NOT EXISTS approval_gates (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      gate_type TEXT NOT NULL,
      reason TEXT NOT NULL,
      requested_by TEXT NOT NULL,
      status TEXT NOT NULL,
      decided_by TEXT,
      decision_note TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_do_approval_gates_work_item_status
      ON approval_gates(work_item_id, status);
  `);

  const tableCols = new Set(
    sql
      .exec("PRAGMA table_info(work_item_state)")
      .toArray()
      .map((col) => PragmaColumnRowSchema.parse(col).name)
  );
  const migrations: Array<[string, string]> = [
    ["lane", "ALTER TABLE work_item_state ADD COLUMN lane TEXT"],
    ["is_brief", "ALTER TABLE work_item_state ADD COLUMN is_brief INTEGER NOT NULL DEFAULT 0"],
    ["external_wait_json", "ALTER TABLE work_item_state ADD COLUMN external_wait_json TEXT"],
    [
      "last_blocked_review_sha",
      "ALTER TABLE work_item_state ADD COLUMN last_blocked_review_sha TEXT",
    ],
    ["snapshot_json", "ALTER TABLE work_item_state ADD COLUMN snapshot_json TEXT"],
  ];
  for (const [colName, ddl] of migrations) {
    if (!tableCols.has(colName)) {
      sql.exec(ddl);
    }
  }

  const workerCols = new Set(
    sql
      .exec("PRAGMA table_info(worker_clients)")
      .toArray()
      .map((col) => PragmaColumnRowSchema.parse(col).name)
  );
  const workerMigrations: Array<[string, string]> = [
    ["role", "ALTER TABLE worker_clients ADD COLUMN role TEXT NOT NULL DEFAULT 'builder'"],
    ["review_focus", "ALTER TABLE worker_clients ADD COLUMN review_focus TEXT"],
    ["is_advisory", "ALTER TABLE worker_clients ADD COLUMN is_advisory INTEGER NOT NULL DEFAULT 0"],
    ["last_event", "ALTER TABLE worker_clients ADD COLUMN last_event TEXT"],
    ["last_event_level", "ALTER TABLE worker_clients ADD COLUMN last_event_level TEXT"],
    ["last_event_message", "ALTER TABLE worker_clients ADD COLUMN last_event_message TEXT"],
    ["last_event_at", "ALTER TABLE worker_clients ADD COLUMN last_event_at TEXT"],
    ["model", "ALTER TABLE worker_clients ADD COLUMN model TEXT"],
    ["effort", "ALTER TABLE worker_clients ADD COLUMN effort TEXT"],
  ];
  for (const [colName, ddl] of workerMigrations) {
    if (!workerCols.has(colName)) {
      sql.exec(ddl);
    }
  }
  sql.exec("UPDATE worker_clients SET role = 'triage' WHERE role = 'pm'");

  const usageCols = new Set(
    sql
      .exec("PRAGMA table_info(agent_usage_events)")
      .toArray()
      .map((col) => PragmaColumnRowSchema.parse(col).name)
  );
  if (!usageCols.has("effort")) {
    sql.exec("ALTER TABLE agent_usage_events ADD COLUMN effort TEXT");
  }
}
