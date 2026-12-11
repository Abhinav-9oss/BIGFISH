CREATE TABLE IF NOT EXISTS usage_budgets (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  daily_limit_usd REAL NOT NULL DEFAULT 0 CHECK (daily_limit_usd >= 0),
  per_request_limit_usd REAL NOT NULL DEFAULT 0 CHECK (per_request_limit_usd >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS usage_reservations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  reserved_usd REAL NOT NULL CHECK (reserved_usd >= 0),
  actual_cost_usd REAL,
  status TEXT NOT NULL CHECK (status IN ('reserved','settled','released')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_usage_reservations_workspace_status ON usage_reservations(workspace_id,status,created_at);
ALTER TABLE usage_records ADD COLUMN actual_cost_usd REAL NOT NULL DEFAULT 0 CHECK (actual_cost_usd >= 0);
ALTER TABLE usage_records ADD COLUMN reservation_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_records_reservation ON usage_records(reservation_id) WHERE reservation_id IS NOT NULL;
