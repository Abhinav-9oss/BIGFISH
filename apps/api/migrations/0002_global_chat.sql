PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS global_chat_messages (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_global_chat_created ON global_chat_messages(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_global_chat_user_created ON global_chat_messages(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS global_chat_reports (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES global_chat_messages(id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('spam','harassment','unsafe','other')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(message_id, reporter_id)
);
CREATE INDEX IF NOT EXISTS idx_global_chat_reports_created ON global_chat_reports(created_at DESC);
