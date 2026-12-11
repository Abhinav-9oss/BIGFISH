CREATE TABLE IF NOT EXISTS compute_nodes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  node_type TEXT NOT NULL CHECK (node_type IN ('browser','native','volunteer')),
  status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online','offline','paused','revoked')),
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  volunteer_consent INTEGER NOT NULL DEFAULT 0 CHECK (volunteer_consent IN (0,1)),
  sandbox_verified INTEGER NOT NULL DEFAULT 0 CHECK (sandbox_verified IN (0,1)),
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_compute_nodes_workspace_status
  ON compute_nodes(workspace_id,status,last_seen_at);
CREATE INDEX IF NOT EXISTS idx_compute_nodes_owner
  ON compute_nodes(owner_id,workspace_id);
