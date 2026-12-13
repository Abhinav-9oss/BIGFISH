#!/usr/bin/env python3
"""Exercise the additive D1 reliability migration and its concurrency SQL using SQLite."""

import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LEGACY = ROOT / "apps" / "api" / "migrations"
PRODUCTION = ROOT / "apps" / "api" / "agent-os-migrations"


def apply(db: sqlite3.Connection, path: Path) -> None:
    db.executescript(path.read_text(encoding="utf-8"))


def columns(db: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in db.execute(f"PRAGMA table_info({table})")}


def main() -> None:
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")

    legacy_files = [
        "0001_initial.sql",
        "0002_global_chat.sql",
        "0002_memory_governance.sql",
        "0003_usage_budgets_and_reservations.sql",
        "0004_task_execution_state.sql",
    ]
    for name in legacy_files:
        apply(db, LEGACY / name)
    apply(db, PRODUCTION / "0001_agent_os_execution.sql")

    baseline_tables = {
        row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        )
    }
    baseline_columns = {table: columns(db, table) for table in baseline_tables}

    apply(db, PRODUCTION / "0002_phase0_reliability.sql")

    tables = {
        row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        )
    }
    assert baseline_tables <= tables, "Reliability migration removed an existing table"
    for table, before in baseline_columns.items():
        assert before <= columns(db, table), f"Reliability migration removed columns from {table}"
    assert {"idempotency_records", "outbox_events"} <= tables

    db.execute("INSERT INTO workspaces (id,name) VALUES ('ws-a','Workspace A')")
    db.execute("INSERT INTO workspaces (id,name) VALUES ('ws-b','Workspace B')")

    # Idempotency keys are unique within a workspace, not globally.
    db.execute(
        """INSERT INTO idempotency_records
           (id,workspace_id,idempotency_key,request_hash,status,expires_at)
           VALUES ('idem-a','ws-a','request-1',?,'pending','2999-01-01T00:00:00Z')""",
        ("a" * 64,),
    )
    db.execute(
        """INSERT INTO idempotency_records
           (id,workspace_id,idempotency_key,request_hash,status,expires_at)
           VALUES ('idem-b','ws-b','request-1',?,'pending','2999-01-01T00:00:00Z')""",
        ("a" * 64,),
    )
    try:
        db.execute(
            """INSERT INTO idempotency_records
               (id,workspace_id,idempotency_key,request_hash,status,expires_at)
               VALUES ('idem-duplicate','ws-a','request-1',?,'pending','2999-01-01T00:00:00Z')""",
            ("a" * 64,),
        )
        raise AssertionError("Duplicate workspace idempotency key was accepted")
    except sqlite3.IntegrityError:
        pass

    # Expired reservations can be atomically reclaimed with the same upsert used by the D1 adapter.
    db.execute(
        "UPDATE idempotency_records SET expires_at='2000-01-01T00:00:00Z' WHERE id='idem-a'"
    )
    db.execute(
        """INSERT INTO idempotency_records
           (id,workspace_id,idempotency_key,request_hash,status,expires_at)
           VALUES ('idem-reclaimed','ws-a','request-1',?,'pending','2999-01-01T00:00:00Z')
           ON CONFLICT(workspace_id,idempotency_key) DO UPDATE SET
             id=excluded.id, request_hash=excluded.request_hash,
             response_json=NULL, status='pending',
             created_at=excluded.created_at, expires_at=excluded.expires_at
           WHERE idempotency_records.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')""",
        ("b" * 64,),
    )
    reclaimed = db.execute(
        "SELECT id,request_hash,status FROM idempotency_records WHERE workspace_id='ws-a' AND idempotency_key='request-1'"
    ).fetchone()
    assert reclaimed["id"] == "idem-reclaimed"
    assert reclaimed["request_hash"] == "b" * 64
    assert reclaimed["status"] == "pending"

    # A stale worker cannot complete a reservation after an expired key is reclaimed.
    db.execute("UPDATE idempotency_records SET expires_at='2000-01-01T00:00:00Z' WHERE id='idem-reclaimed'")
    db.execute(
        """INSERT INTO idempotency_records
           (id,workspace_id,idempotency_key,request_hash,status,expires_at)
           VALUES ('idem-current','ws-a','request-1',?,'pending','2999-01-01T00:00:00Z')
           ON CONFLICT(workspace_id,idempotency_key) DO UPDATE SET
             id=excluded.id, request_hash=excluded.request_hash,
             response_json=NULL, status='pending',
             created_at=excluded.created_at, expires_at=excluded.expires_at
           WHERE idempotency_records.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')""",
        ("c" * 64,),
    )
    stale_completion = db.execute(
        """UPDATE idempotency_records SET status='completed',response_json='{"stale":true}'
           WHERE workspace_id='ws-a' AND idempotency_key='request-1'
             AND id='idem-reclaimed' AND status='pending'"""
    )
    assert stale_completion.rowcount == 0, "A stale reservation must not complete a newer reservation"
    current_completion = db.execute(
        """UPDATE idempotency_records SET status='completed',response_json='{"current":true}'
           WHERE workspace_id='ws-a' AND idempotency_key='request-1'
             AND id='idem-current' AND status='pending'"""
    )
    assert current_completion.rowcount == 1

    # Validate bounded outbox claiming, lease exclusion, acknowledgement and retry/dead-letter behavior.
    payload = json.dumps({"taskId": "task-1", "status": "queued"})
    db.execute(
        """INSERT INTO outbox_events
           (id,workspace_id,event_type,event_version,aggregate_type,aggregate_id,payload_json)
           VALUES ('event-1','ws-a','task.queued',1,'task','task-1',?)""",
        (payload,),
    )
    db.execute(
        """UPDATE outbox_events
           SET claim_token='claim-a',
               claimed_until=strftime('%Y-%m-%dT%H:%M:%fZ','now','+60 seconds'),
               attempt_count=attempt_count+1
           WHERE id IN (
             SELECT id FROM outbox_events
             WHERE published_at IS NULL AND dead_lettered_at IS NULL AND attempt_count < 10
               AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
               AND (claimed_until IS NULL OR claimed_until <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
             ORDER BY created_at ASC,id ASC LIMIT 25
           )
           AND published_at IS NULL AND dead_lettered_at IS NULL
           AND (claimed_until IS NULL OR claimed_until <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))"""
    )
    claimed = db.execute("SELECT claim_token,attempt_count FROM outbox_events WHERE id='event-1'").fetchone()
    assert claimed["claim_token"] == "claim-a" and claimed["attempt_count"] == 1

    # A different publisher cannot claim a live lease.
    db.execute(
        """UPDATE outbox_events SET claim_token='claim-b'
           WHERE id IN (SELECT id FROM outbox_events WHERE published_at IS NULL
             AND (claimed_until IS NULL OR claimed_until <= strftime('%Y-%m-%dT%H:%M:%fZ','now')))"""
    )
    assert db.execute("SELECT claim_token FROM outbox_events WHERE id='event-1'").fetchone()[0] == "claim-a"

    # Only the current claim token may acknowledge an event.
    wrong_ack = db.execute(
        """UPDATE outbox_events SET published_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE id='event-1' AND claim_token='wrong-token' AND published_at IS NULL"""
    )
    assert wrong_ack.rowcount == 0
    db.execute(
        """UPDATE outbox_events SET published_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
             claim_token=NULL,claimed_until=NULL,next_attempt_at=NULL,last_error_code=NULL
           WHERE id='event-1' AND claim_token='claim-a' AND published_at IS NULL"""
    )
    assert db.execute("SELECT published_at FROM outbox_events WHERE id='event-1'").fetchone()[0]

    # An expired final-attempt lease must transition to dead-letter, not remain invisible.
    db.execute(
        """INSERT INTO outbox_events
           (id,workspace_id,event_type,event_version,aggregate_type,aggregate_id,payload_json,
            attempt_count,claim_token,claimed_until)
           VALUES ('event-final','ws-a','task.failed',1,'task','task-final',?,10,
                   'expired-final-claim','2000-01-01T00:00:00Z')""",
        (payload,),
    )
    db.execute(
        """UPDATE outbox_events
           SET dead_lettered_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
               claim_token=NULL,claimed_until=NULL,next_attempt_at=NULL,
               last_error_code='LEASE_EXPIRED_MAX_ATTEMPTS'
           WHERE published_at IS NULL AND dead_lettered_at IS NULL
             AND attempt_count >= 10 AND claimed_until IS NOT NULL
             AND claimed_until <= strftime('%Y-%m-%dT%H:%M:%fZ','now')"""
    )
    final_event = db.execute(
        "SELECT dead_lettered_at,claim_token,last_error_code FROM outbox_events WHERE id='event-final'"
    ).fetchone()
    assert final_event["dead_lettered_at"] is not None
    assert final_event["claim_token"] is None
    assert final_event["last_error_code"] == "LEASE_EXPIRED_MAX_ATTEMPTS"

    # A domain write and its outbox event must roll back together on failure.
    db.commit()
    try:
        with db:
            db.execute(
                "INSERT INTO projects (id,workspace_id,name) VALUES ('project-rollback','ws-a','Rollback check')"
            )
            db.execute(
                """INSERT INTO outbox_events
                   (id,workspace_id,event_type,event_version,aggregate_type,aggregate_id,payload_json)
                   VALUES ('event-invalid','ws-a','task.created',1,'task','task-2','not-json')"""
            )
    except sqlite3.IntegrityError:
        pass
    assert db.execute("SELECT 1 FROM projects WHERE id='project-rollback'").fetchone() is None

    # Foreign keys and all existing baseline tables remain valid.
    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    print("D1 reliability migration tests passed: additive schema, tenant-scoped idempotency, reclaim, outbox leases, acknowledgement and atomic rollback")


if __name__ == "__main__":
    main()
