ALTER TABLE tasks ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0);
CREATE INDEX IF NOT EXISTS idx_tasks_lease_generation ON tasks(workspace_id,status,lease_generation,locked_until);

CREATE TABLE IF NOT EXISTS task_checkpoints (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  adapter_type TEXT NOT NULL CHECK (adapter_type IN ('workflow','agent','ai-context','browser','terminal','script','file','runtime')),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 40),
  engine_version TEXT NOT NULL CHECK (length(engine_version) BETWEEN 1 AND 40),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  parent_checkpoint_id TEXT REFERENCES task_checkpoints(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 180),
  fencing_token INTEGER NOT NULL CHECK (fencing_token > 0),
  step_id TEXT NOT NULL CHECK (length(step_id) BETWEEN 1 AND 120),
  payload_json TEXT NOT NULL CHECK (length(payload_json) <= 49152),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  compatibility_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(task_id,sequence),
  UNIQUE(task_id,idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_task_checkpoints_latest ON task_checkpoints(workspace_id,task_id,adapter_type,sequence DESC);
CREATE INDEX IF NOT EXISTS idx_task_checkpoints_fence ON task_checkpoints(task_id,fencing_token);
