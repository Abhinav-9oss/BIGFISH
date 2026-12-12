# BIGFISH Phase 0 — D1 Reliability and Migration Design

## Compatibility rule

BIGFISH currently uses Cloudflare D1. This document intentionally does not introduce Prisma or PostgreSQL. All proposed schema changes must be additive SQLite-compatible migrations.

Production Wrangler configuration points to:

- D1 binding: `DB`
- Migration directory: `apps/api/agent-os-migrations`

The existing schema history in `apps/api/migrations` must remain untouched. Existing migration filenames, especially the two separately named `0002_*.sql` files, must not be renamed or consolidated.

## Proposed next production migration

Target filename: `apps/api/agent-os-migrations/0002_phase0_reliability.sql`

This is a proposal only. Do not deploy it until the live D1 schema is inspected and a staging migration test passes.

### Idempotency table

```sql
CREATE TABLE IF NOT EXISTS idempotency_records (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 255),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  response_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expiry
  ON idempotency_records(expires_at);
```

### Outbox table

```sql
CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL CHECK (event_version >= 1),
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  published_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_events(published_at, created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_aggregate
  ON outbox_events(workspace_id, aggregate_type, aggregate_id, created_at);
```

## Transaction and delivery semantics

1. A domain write and its outbox insert must be submitted in one D1 batch.
2. The publisher claims a bounded set of unpublished events.
3. Delivery is at-least-once; consumers must deduplicate by event ID.
4. Mark an event published only after the downstream publisher confirms acceptance.
5. Retry transient errors with bounded backoff.
6. Store sanitized error codes only; never persist credentials or raw provider responses in event metadata.
7. Idempotency requests with the same workspace/key and same request hash return the recorded result.
8. Reusing the same key with a different request hash returns a conflict.
9. Expired records may be cleaned up by a bounded scheduled task; cleanup must not block request handling.

## Required tests before deployment

- Empty database: production baseline then proposed migration applies.
- Existing data: rows in workspaces and tasks remain unchanged.
- Foreign keys: `PRAGMA foreign_key_check` returns no rows.
- Idempotency uniqueness is workspace-scoped.
- Same key + same hash does not create a second operation.
- Same key + different hash returns a conflict.
- Pending event survives publisher failure.
- Duplicate event delivery does not duplicate consumer effects.
- Event payloads contain no access tokens, passwords or provider credentials.
- Existing Agent OS task scheduling, retry, cancellation and heartbeat flows remain operational.

## Prisma decision

Prisma migrations are not applicable to the current D1 production path. Introducing Prisma would require a separately approved database architecture migration and must not be bundled into Phase 0.
