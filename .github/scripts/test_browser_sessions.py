from pathlib import Path
import sqlite3

root = Path(__file__).resolve().parents[2]
db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")
db.execute("CREATE TABLE workspaces (id TEXT PRIMARY KEY)")
db.execute("CREATE TABLE users (id TEXT PRIMARY KEY)")
db.executemany("INSERT INTO workspaces(id) VALUES (?)", [("workspace-a",), ("workspace-b",)])
db.executemany("INSERT INTO users(id) VALUES (?)", [("user-a",), ("user-b",)])
migration = root / "apps/api/migrations/0006_browser_sessions.sql"
db.executescript(migration.read_text())

reserve = """
INSERT INTO browser_sessions
  (id,workspace_id,user_id,runtime_session_id,expires_at,hard_expires_at)
SELECT ?,?,?,?,?,?
WHERE (
  SELECT COUNT(*) FROM browser_sessions
  WHERE workspace_id=? AND user_id=?
    AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    AND hard_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
) < 2
"""
expiry = "2999-01-01T00:00:00.000Z"
hard_expiry = "2999-01-01T00:15:00.000Z"

for index in range(2):
    result = db.execute(
        reserve,
        (f"session-a-{index}", "workspace-a", "user-a", f"runtime-a-{index}", expiry, hard_expiry,
         "workspace-a", "user-a"),
    )
    assert result.rowcount == 1

blocked = db.execute(
    reserve,
    ("session-a-overflow", "workspace-a", "user-a", "runtime-a-overflow", expiry, hard_expiry,
     "workspace-a", "user-a"),
)
assert blocked.rowcount == 0, "A third concurrent reservation must not exceed the per-user limit"

other_user = db.execute(
    reserve,
    ("session-b-1", "workspace-a", "user-b", "runtime-b-1", expiry, hard_expiry,
     "workspace-a", "user-b"),
)
assert other_user.rowcount == 1, "Session ownership limits must be scoped to the user"

other_workspace = db.execute(
    reserve,
    ("session-other-workspace", "workspace-b", "user-a", "runtime-other-workspace", expiry, hard_expiry,
     "workspace-b", "user-a"),
)
assert other_workspace.rowcount == 1, "Session ownership must be scoped to the workspace"

db.execute(
    "UPDATE browser_sessions SET expires_at=MIN(?,hard_expires_at) WHERE id=?",
    ("3000-01-01T00:00:00.000Z", "session-a-0"),
)
stored_expiry = db.execute(
    "SELECT expires_at,hard_expires_at FROM browser_sessions WHERE id='session-a-0'"
).fetchone()
assert stored_expiry[0] == hard_expiry, "Idle renewal must never extend the hard expiry"

db.execute("DELETE FROM users WHERE id='user-a'")
assert db.execute("SELECT COUNT(*) FROM browser_sessions WHERE user_id='user-a'").fetchone()[0] == 0
print("browser session migration, quota, ownership and hard-expiry checks passed")
