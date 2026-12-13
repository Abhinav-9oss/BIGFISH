CREATE TABLE IF NOT EXISTS shadow_environments (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  status TEXT NOT NULL DEFAULT 'waiting_for_host'
    CHECK (status IN ('waiting_for_host','provisioning','ready','stopped','failed')),
  runtime_type TEXT NOT NULL DEFAULT 'isolated_browser'
    CHECK (runtime_type = 'isolated_browser'),
  host_node_id TEXT REFERENCES compute_nodes(id) ON DELETE SET NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_active_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_shadow_environments_workspace_status
  ON shadow_environments(workspace_id,status,updated_at);
CREATE INDEX IF NOT EXISTS idx_shadow_environments_owner
  ON shadow_environments(owner_id,workspace_id);

CREATE TABLE IF NOT EXISTS shadow_environment_state (
  environment_id TEXT NOT NULL REFERENCES shadow_environments(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  state_key TEXT NOT NULL CHECK (
    length(state_key) BETWEEN 1 AND 80
    AND lower(state_key) NOT LIKE '%password%'
    AND lower(state_key) NOT LIKE '%cookie%'
    AND lower(state_key) NOT LIKE '%token%'
    AND lower(state_key) NOT LIKE '%secret%'
    AND lower(state_key) NOT LIKE '%authorization%'
    AND lower(state_key) NOT LIKE '%credential%'
    AND lower(state_key) NOT LIKE '%private%key%'
    AND lower(state_key) NOT LIKE '%api%key%'
    AND lower(state_key) NOT LIKE '%session%'
  ),
  state_json TEXT NOT NULL CHECK (length(state_json) <= 32768),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (environment_id,state_key)
);
CREATE INDEX IF NOT EXISTS idx_shadow_environment_state_workspace
  ON shadow_environment_state(workspace_id,environment_id);
