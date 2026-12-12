CREATE TABLE IF NOT EXISTS nexus_executions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  runtime TEXT NOT NULL CHECK (runtime IN ('browser_javascript')),
  status TEXT NOT NULL CHECK (status IN ('running','completed','failed','cancelled','timed_out')),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0 AND duration_ms <= 3000),
  output_bytes INTEGER NOT NULL DEFAULT 0 CHECK (output_bytes >= 0 AND output_bytes <= 160000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_nexus_executions_user_created ON nexus_executions(workspace_id,user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nexus_executions_user_status ON nexus_executions(workspace_id,user_id,status);
