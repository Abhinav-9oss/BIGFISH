CREATE TABLE IF NOT EXISTS runtime_checkpoints (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  completed_step_ids_json TEXT NOT NULL DEFAULT '[]',
  state_json TEXT NOT NULL DEFAULT 'null',
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (workspace_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_runtime_checkpoints_updated
  ON runtime_checkpoints(workspace_id, updated_at DESC);
