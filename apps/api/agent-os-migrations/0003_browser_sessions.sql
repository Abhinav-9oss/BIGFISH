-- Server-side ownership records for isolated remote browser sessions.
CREATE TABLE IF NOT EXISTS browser_sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  runtime_session_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_used_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  hard_expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_browser_sessions_owner_expiry
  ON browser_sessions(workspace_id, user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_browser_sessions_expiry
  ON browser_sessions(expires_at);
