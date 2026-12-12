CREATE TABLE IF NOT EXISTS universal_checkpoints (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  environment_id TEXT NOT NULL REFERENCES shadow_environments(id) ON DELETE CASCADE,
  adapter_type TEXT NOT NULL CHECK (adapter_type IN ('workflow','agent','ai-context','browser','terminal','script','file','runtime')),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 40),
  engine_version TEXT NOT NULL CHECK (length(engine_version) BETWEEN 1 AND 40),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  parent_checkpoint_id TEXT REFERENCES universal_checkpoints(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 120),
  task_id TEXT,
  step_id TEXT,
  payload_json TEXT NOT NULL CHECK (length(payload_json) <= 49152),
  payload_sha256 TEXT NOT NULL CHECK (length(payload_sha256) = 64),
  compatibility_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(environment_id, sequence),
  UNIQUE(environment_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_universal_checkpoints_workspace_env_sequence ON universal_checkpoints(workspace_id,environment_id,sequence DESC);
CREATE INDEX IF NOT EXISTS idx_universal_checkpoints_owner ON universal_checkpoints(owner_id,workspace_id,environment_id);
