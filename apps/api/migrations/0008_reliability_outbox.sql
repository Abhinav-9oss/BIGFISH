PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS idempotency_records (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  status TEXT NOT NULL CHECK (status IN ('pending','completed','failed')),
  response_json TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (workspace_id, idempotency_key),
  CHECK ((status = 'completed' AND response_json IS NOT NULL) OR (status IN ('pending','failed') AND response_json IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expiry ON idempotency_records(expires_at);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL CHECK (event_version >= 1),
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at TEXT,
  claim_token TEXT,
  claimed_until TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  published_at TEXT,
  dead_lettered_at TEXT,
  CHECK (published_at IS NULL OR dead_lettered_at IS NULL)
);
CREATE INDEX IF NOT EXISTS idx_outbox_ready ON outbox_events(published_at, dead_lettered_at, next_attempt_at, claimed_until, created_at, id);
CREATE INDEX IF NOT EXISTS idx_outbox_aggregate ON outbox_events(workspace_id, aggregate_type, aggregate_id);
