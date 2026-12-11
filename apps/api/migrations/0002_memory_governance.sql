ALTER TABLE memories ADD COLUMN source TEXT NOT NULL DEFAULT 'user_created';
ALTER TABLE memories ADD COLUMN training_consent INTEGER NOT NULL DEFAULT 0 CHECK (training_consent IN (0,1));
CREATE INDEX IF NOT EXISTS idx_memories_user_scope ON memories(workspace_id,user_id,created_at DESC);
