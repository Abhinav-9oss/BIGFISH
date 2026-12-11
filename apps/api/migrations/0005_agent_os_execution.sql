ALTER TABLE tasks ADD COLUMN parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN delegated_by_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN delegation_depth INTEGER NOT NULL DEFAULT 0 CHECK (delegation_depth BETWEEN 0 AND 3);
ALTER TABLE tasks ADD COLUMN delegation_key TEXT;
ALTER TABLE tasks ADD COLUMN schedule_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_delegation_idempotency
  ON tasks(workspace_id,parent_task_id,delegation_key)
  WHERE parent_task_id IS NOT NULL AND delegation_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_agent_running
  ON tasks(workspace_id,agent_id,status,locked_until);

CREATE TABLE IF NOT EXISTS agent_schedules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  input_json TEXT NOT NULL DEFAULT '{}',
  interval_minutes INTEGER NOT NULL CHECK (interval_minutes BETWEEN 5 AND 10080),
  next_run_at TEXT NOT NULL,
  last_run_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_schedules_due
  ON agent_schedules(status,next_run_at);

CREATE TABLE IF NOT EXISTS agent_runtime_heartbeats (
  id TEXT PRIMARY KEY CHECK (id = 'primary'),
  status TEXT NOT NULL,
  model_id TEXT,
  model_ready INTEGER NOT NULL DEFAULT 0 CHECK (model_ready IN (0,1)),
  available_memory_mb INTEGER,
  last_checked_at TEXT NOT NULL,
  last_error_code TEXT
);
