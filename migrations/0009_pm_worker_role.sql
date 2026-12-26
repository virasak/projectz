CREATE TABLE worker_device_enrollments_new (
  id TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  user_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
  public_key_spki TEXT NOT NULL,
  public_key_fingerprint TEXT NOT NULL,
  device_name TEXT NOT NULL,
  hostname TEXT NOT NULL,
  requested_role TEXT NOT NULL CHECK (requested_role IN ('builder', 'reviewer', 'pm')),
  requested_project TEXT,
  lane TEXT,
  runtime TEXT NOT NULL DEFAULT 'agy',
  review_focus TEXT,
  is_advisory INTEGER NOT NULL DEFAULT 0,
  client_version TEXT,
  interval_seconds INTEGER NOT NULL DEFAULT 5,
  last_polled_at TEXT,
  expires_at TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  approved_actor_id TEXT,
  approved_project_id TEXT,
  denied_by TEXT,
  denied_at TEXT,
  decision_note TEXT,
  consumed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO worker_device_enrollments_new SELECT * FROM worker_device_enrollments;

DROP TABLE worker_device_enrollments;

ALTER TABLE worker_device_enrollments_new RENAME TO worker_device_enrollments;

CREATE INDEX idx_worker_device_enrollments_status_expires
  ON worker_device_enrollments(status, expires_at);
CREATE INDEX idx_worker_device_enrollments_user_code
  ON worker_device_enrollments(user_code);
CREATE INDEX idx_worker_device_enrollments_public_key_fingerprint
  ON worker_device_enrollments(public_key_fingerprint);
