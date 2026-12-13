import sqlite3
from pathlib import Path

db = sqlite3.connect(":memory:")
db.execute("PRAGMA foreign_keys = ON")
legacy = Path("apps/api/migrations")
for name in [
    "0001_initial.sql",
    "0002_global_chat.sql",
    "0002_memory_governance.sql",
    "0003_usage_budgets_and_reservations.sql",
    "0004_task_execution_state.sql",
]:
    db.executescript((legacy / name).read_text())
for migration in sorted(Path("apps/api/agent-os-migrations").glob("*.sql")):
    db.executescript(migration.read_text())

db.execute("INSERT INTO users (id,email) VALUES ('owner-a','a@example.test'),('owner-b','b@example.test')")
db.execute("INSERT INTO workspaces (id,name) VALUES ('workspace-a','A'),('workspace-b','B')")
db.execute("INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ('workspace-a','owner-a','owner'),('workspace-b','owner-b','owner')")

upsert = """
INSERT INTO compute_nodes
  (id,workspace_id,owner_id,node_type,status,capabilities_json,volunteer_consent,sandbox_verified,last_seen_at)
VALUES (?,?,?,?, 'online',?,?,0,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
ON CONFLICT(id) DO UPDATE SET
  status='online',capabilities_json=excluded.capabilities_json,
  volunteer_consent=excluded.volunteer_consent,
  last_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE compute_nodes.workspace_id=excluded.workspace_id
  AND compute_nodes.owner_id=excluded.owner_id
  AND compute_nodes.status!='revoked'
"""

def register(node_id, workspace_id, owner_id, node_type):
    db.execute(upsert, (node_id, workspace_id, owner_id, node_type, "{}", 0))
    saved = db.execute(
        "SELECT id,node_type,status FROM compute_nodes WHERE id=? AND workspace_id=? AND owner_id=? LIMIT 1",
        (node_id, workspace_id, owner_id),
    ).fetchone()
    if not saved or saved[1] != node_type:
        return "COMPUTE_NODE_ID_CONFLICT", 409
    if saved[2] == "revoked":
        return "COMPUTE_NODE_REVOKED", 403
    if saved[2] != "online":
        return "COMPUTE_NODE_NOT_ACTIVE", 409
    return "online", 201

db.execute(
    "INSERT INTO compute_nodes (id,workspace_id,owner_id,node_type,status,capabilities_json) VALUES (?,?,?,?,?,?)",
    ("revoked-node-1234", "workspace-a", "owner-a", "browser", "revoked", "{}"),
)
assert register("revoked-node-1234", "workspace-a", "owner-a", "browser") == ("COMPUTE_NODE_REVOKED", 403)
assert db.execute("SELECT status FROM compute_nodes WHERE id='revoked-node-1234'").fetchone()[0] == "revoked"

db.execute(
    "INSERT INTO compute_nodes (id,workspace_id,owner_id,node_type,status,capabilities_json) VALUES (?,?,?,?,?,?)",
    ("paused-node-1234", "workspace-a", "owner-a", "browser", "paused", "{}"),
)
assert register("paused-node-1234", "workspace-a", "owner-a", "browser") == ("online", 201)
assert db.execute("SELECT status FROM compute_nodes WHERE id='paused-node-1234'").fetchone()[0] == "online"

db.execute(
    "INSERT INTO compute_nodes (id,workspace_id,owner_id,node_type,status,capabilities_json) VALUES (?,?,?,?,?,?)",
    ("foreign-node-1234", "workspace-b", "owner-b", "browser", "online", "{}"),
)
assert register("foreign-node-1234", "workspace-a", "owner-a", "browser") == ("COMPUTE_NODE_ID_CONFLICT", 409)
assert db.execute("SELECT workspace_id,owner_id FROM compute_nodes WHERE id='foreign-node-1234'").fetchone() == ("workspace-b", "owner-b")


heartbeat = """
UPDATE compute_nodes
SET last_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE id=? AND workspace_id=? AND owner_id=? AND status='online'
"""
db.execute(
    "INSERT INTO compute_nodes (id,workspace_id,owner_id,node_type,status,capabilities_json) VALUES (?,?,?,?,?,?)",
    ("heartbeat-paused-node-1234", "workspace-a", "owner-a", "browser", "paused", "{}"),
)
paused_result = db.execute(heartbeat, ("heartbeat-paused-node-1234", "workspace-a", "owner-a"))
assert paused_result.rowcount == 0
assert db.execute("SELECT status FROM compute_nodes WHERE id='heartbeat-paused-node-1234'").fetchone()[0] == "paused"

db.execute(
    "INSERT INTO compute_nodes (id,workspace_id,owner_id,node_type,status,capabilities_json) VALUES (?,?,?,?,?,?)",
    ("paused-native-1234", "workspace-a", "owner-a", "native", "paused", "{}"),
)
native_heartbeat = """
INSERT INTO compute_nodes
  (id,workspace_id,owner_id,node_type,status,capabilities_json,volunteer_consent,sandbox_verified,last_seen_at,updated_at)
VALUES (?,?,?,'native','online',?,0,0,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'))
ON CONFLICT(id) DO UPDATE SET status='online',capabilities_json=excluded.capabilities_json,
  last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at
WHERE compute_nodes.workspace_id=excluded.workspace_id
  AND compute_nodes.owner_id=excluded.owner_id
  AND compute_nodes.status NOT IN ('revoked','paused')
"""
db.execute(native_heartbeat, ("paused-native-1234", "workspace-a", "owner-a", "{}"))
assert db.execute("SELECT status FROM compute_nodes WHERE id='paused-native-1234'").fetchone()[0] == "paused"

db.execute(
    "INSERT INTO compute_nodes (id,workspace_id,owner_id,node_type,status,capabilities_json) VALUES (?,?,?,?,?,?)",
    ("active-browser-1234", "workspace-a", "owner-a", "browser", "online", "{}"),
)
active_result = db.execute(heartbeat, ("active-browser-1234", "workspace-a", "owner-a"))
assert active_result.rowcount == 1
assert db.execute("SELECT status FROM compute_nodes WHERE id='active-browser-1234'").fetchone()[0] == "online"

print("Validated liveness-only heartbeats and paused/revoked node state preservation")

