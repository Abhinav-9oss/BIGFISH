CREATE TABLE IF NOT EXISTS compute_usage_daily (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  usage_date TEXT NOT NULL,
  tasks_started INTEGER NOT NULL DEFAULT 0 CHECK (tasks_started >= 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (workspace_id, usage_date)
);
CREATE INDEX IF NOT EXISTS idx_compute_usage_daily_date
  ON compute_usage_daily(usage_date, workspace_id);
