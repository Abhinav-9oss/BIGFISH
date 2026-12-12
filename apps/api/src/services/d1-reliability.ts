import type {
  BeginIdempotencyInput,
  BeginIdempotencyResult,
  ClaimedOutboxEvent,
  IdempotencyStore,
  OutboxEventInput,
  OutboxStore,
  ReliabilityServices,
  TenantContext,
} from "./reliability-contracts.js";

const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
const MAX_IDEMPOTENCY_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_OUTBOX_ATTEMPTS = 10;
const MAX_OUTBOX_PAYLOAD_BYTES = 128 * 1024;
const SENSITIVE_FIELD = /(^|_)(password|passphrase|token|secret|authorization|credential)(_|$)|(^|_)(access|refresh|client|session|api|private)_?(token|secret|key)(_|$)/i;

function normalizeFieldName(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^a-zA-Z0-9]+/g, "_").toLowerCase();
}

interface IdempotencyRow {
  id: string;
  request_hash: string;
  response_json: string | null;
  status: "pending" | "completed" | "failed";
}

interface OutboxRow {
  id: string;
  workspace_id: string;
  event_type: string;
  event_version: number;
  aggregate_type: string;
  aggregate_id: string;
  payload_json: string;
  created_at: string;
  attempt_count: number;
}

function assertTenant(tenant: TenantContext): void {
  if (!tenant.workspaceId || tenant.workspaceId.length > 120 || !tenant.userId || tenant.userId.length > 120) {
    throw new TypeError("A valid authenticated tenant context is required");
  }
}

function assertKey(key: string): void {
  if (typeof key !== "string" || key.length < 1 || key.length > 255 || key.trim() !== key) {
    throw new TypeError("Idempotency key must contain 1 to 255 non-whitespace characters");
  }
}

function assertRequestHash(hash: string): void {
  if (!/^[a-f0-9]{64}$/i.test(hash)) {
    throw new TypeError("Request hash must be a SHA-256 hexadecimal digest");
  }
}

function jsonStringify(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string") throw new TypeError("Value must be JSON serializable");
  return serialized;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]),
    );
  }
  return value;
}

export async function createRequestHash(value: unknown): Promise<string> {
  const serialized = jsonStringify(canonicalize(value));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function assertSafePayload(value: unknown, depth = 0): void {
  if (depth > 12) throw new TypeError("Outbox payload nesting exceeds the supported depth");
  if (Array.isArray(value)) {
    for (const item of value) assertSafePayload(item, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_FIELD.test(normalizeFieldName(key))) throw new TypeError("Outbox payload contains a prohibited sensitive field");
    assertSafePayload(nested, depth + 1);
  }
}

function boundedInteger(value: number, fallback: number, min: number, max: number, label: string): number {
  const selected = Number.isInteger(value) ? value : fallback;
  if (selected < min || selected > max) throw new RangeError(label + " is outside the supported range");
  return selected;
}

function safeErrorCode(value: string, fallback: string): string {
  return /^[A-Z0-9_]{1,80}$/.test(value) ? value : fallback;
}

export class D1IdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: D1Database) {}

  async begin(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult> {
    assertTenant(input.tenant);
    assertKey(input.key);
    assertRequestHash(input.requestHash);
    const ttlSeconds = boundedInteger(
      input.ttlSeconds ?? DEFAULT_IDEMPOTENCY_TTL_SECONDS,
      DEFAULT_IDEMPOTENCY_TTL_SECONDS,
      1,
      MAX_IDEMPOTENCY_TTL_SECONDS,
      "Idempotency TTL",
    );
    const id = crypto.randomUUID();
    const inserted = await this.db.prepare(`
      INSERT INTO idempotency_records
        (id, workspace_id, idempotency_key, request_hash, response_json, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, NULL, 'pending',
        strftime('%Y-%m-%dT%H:%M:%fZ','now'),
        strftime('%Y-%m-%dT%H:%M:%fZ','now', '+' || ? || ' seconds'))
      ON CONFLICT(workspace_id, idempotency_key) DO UPDATE SET
        id = excluded.id,
        request_hash = excluded.request_hash,
        response_json = NULL,
        status = 'pending',
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
      WHERE idempotency_records.expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `).bind(id, input.tenant.workspaceId, input.key, input.requestHash.toLowerCase(), ttlSeconds).run();

    const row = await this.db.prepare(`
      SELECT id, request_hash, response_json, status
      FROM idempotency_records
      WHERE workspace_id = ? AND idempotency_key = ?
      LIMIT 1
    `).bind(input.tenant.workspaceId, input.key).first<IdempotencyRow>();

    if (!row) throw new Error("Idempotency record could not be read after reservation");
    if (Number(inserted.meta.changes ?? 0) > 0) return { kind: "started", recordId: row.id };
    if (row.request_hash !== input.requestHash.toLowerCase()) return { kind: "conflict" };
    if (row.status === "pending") return { kind: "in_progress" };
    if (row.status === "failed") return { kind: "failed" };
    if (row.response_json === null) throw new Error("Completed idempotency record is missing its response");
    return { kind: "replay", response: JSON.parse(row.response_json) as unknown };
  }

  async complete(tenant: TenantContext, key: string, reservationId: string, response: unknown) {
    assertTenant(tenant);
    assertKey(key);
    const responseJson = jsonStringify(response);
    const result = await this.db.prepare(`
      UPDATE idempotency_records
      SET status = 'completed', response_json = ?
      WHERE workspace_id = ? AND idempotency_key = ? AND id = ? AND status = 'pending'
        AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `).bind(responseJson, tenant.workspaceId, key, reservationId).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async fail(tenant: TenantContext, key: string, reservationId: string, errorCode: string) {
    assertTenant(tenant);
    assertKey(key);
    const result = await this.db.prepare(`
      UPDATE idempotency_records
      SET status = 'failed', response_json = ?
      WHERE workspace_id = ? AND idempotency_key = ? AND status = 'pending'
        AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `).bind(JSON.stringify({ errorCode: safeErrorCode(errorCode, "REQUEST_FAILED") }), tenant.workspaceId, key, reservationId).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async deleteExpired(limit = 100): Promise<number> {
    const boundedLimit = boundedInteger(limit, 100, 1, 1000, "Cleanup limit");
    const result = await this.db.prepare(`
      DELETE FROM idempotency_records
      WHERE id IN (
        SELECT id FROM idempotency_records
        WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now')
        ORDER BY expires_at ASC
        LIMIT ?
      )
    `).bind(boundedLimit).run();
    return Number(result.meta.changes ?? 0);
  }
}

export class D1OutboxStore implements OutboxStore {
  constructor(private readonly db: D1Database) {}

  prepareAppend(event: OutboxEventInput): D1PreparedStatement {
    assertTenant(event.tenant);
    if (!event.id || event.id.length > 120) throw new TypeError("Outbox event ID is invalid");
    if (!event.eventType || event.eventType.length > 120) throw new TypeError("Outbox event type is invalid");
    if (!Number.isInteger(event.eventVersion) || event.eventVersion < 1) throw new TypeError("Outbox event version is invalid");
    if (!event.aggregateType || event.aggregateType.length > 80) throw new TypeError("Outbox aggregate type is invalid");
    if (!event.aggregateId || event.aggregateId.length > 120) throw new TypeError("Outbox aggregate ID is invalid");
    assertSafePayload(event.payload);
    const payloadJson = jsonStringify(event.payload);
    if (new TextEncoder().encode(payloadJson).byteLength > MAX_OUTBOX_PAYLOAD_BYTES) {
      throw new RangeError("Outbox payload exceeds the 128 KiB limit");
    }
    return this.db.prepare(`
      INSERT INTO outbox_events
        (id, workspace_id, event_type, event_version, aggregate_type, aggregate_id, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      event.id,
      event.tenant.workspaceId,
      event.eventType,
      event.eventVersion,
      event.aggregateType,
      event.aggregateId,
      payloadJson,
    );
  }

  async append(event: OutboxEventInput): Promise<void> {
    await this.prepareAppend(event).run();
  }

  async claimPending(limit = 25, leaseSeconds = 60): Promise<ClaimedOutboxEvent[]> {
    const boundedLimit = boundedInteger(limit, 25, 1, 100, "Outbox claim limit");
    const boundedLease = boundedInteger(leaseSeconds, 60, 15, 3600, "Outbox claim lease");
    const claimToken = crypto.randomUUID();
    await this.db.prepare(`
      UPDATE outbox_events
      SET dead_lettered_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
          claim_token = NULL,
          claimed_until = NULL,
          next_attempt_at = NULL,
          last_error_code = 'LEASE_EXPIRED_MAX_ATTEMPTS'
      WHERE published_at IS NULL AND dead_lettered_at IS NULL
        AND attempt_count >= ?
        AND claimed_until IS NOT NULL
        AND claimed_until <= strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `).bind(MAX_OUTBOX_ATTEMPTS).run();
    await this.db.prepare(`
      UPDATE outbox_events
      SET claim_token = ?,
          claimed_until = strftime('%Y-%m-%dT%H:%M:%fZ','now', '+' || ? || ' seconds'),
          attempt_count = attempt_count + 1
      WHERE id IN (
        SELECT id FROM outbox_events
        WHERE published_at IS NULL
          AND dead_lettered_at IS NULL
          AND attempt_count < ?
          AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
          AND (claimed_until IS NULL OR claimed_until <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        ORDER BY created_at ASC, id ASC
        LIMIT ?
      )
      AND published_at IS NULL
      AND dead_lettered_at IS NULL
      AND (claimed_until IS NULL OR claimed_until <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    `).bind(claimToken, boundedLease, MAX_OUTBOX_ATTEMPTS, boundedLimit).run();

    const rows = await this.db.prepare(`
      SELECT id, workspace_id, event_type, event_version, aggregate_type, aggregate_id,
             payload_json, created_at, attempt_count
      FROM outbox_events
      WHERE claim_token = ? AND published_at IS NULL
      ORDER BY created_at ASC, id ASC
    `).bind(claimToken).all<OutboxRow & { payload_json: string }>();

    return (rows.results ?? []).map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      eventType: row.event_type,
      eventVersion: row.event_version,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      payload: JSON.parse(row.payload_json) as Readonly<Record<string, unknown>>,
      createdAt: row.created_at,
      attemptCount: row.attempt_count,
      claimToken,
    }));
  }

  async markPublished(eventId: string, claimToken: string): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE outbox_events
      SET published_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
          claim_token = NULL, claimed_until = NULL, next_attempt_at = NULL, last_error_code = NULL
      WHERE id = ? AND claim_token = ? AND published_at IS NULL
        AND claimed_until > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `).bind(eventId, claimToken).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async recordFailure(
    eventId: string,
    claimToken: string,
    errorCode: string,
    retryAfterSeconds = 60,
  ): Promise<boolean> {
    const retryDelay = boundedInteger(retryAfterSeconds, 60, 1, 86400, "Outbox retry delay");
    const result = await this.db.prepare(`
      UPDATE outbox_events
      SET next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ','now', '+' || ? || ' seconds'),
          dead_lettered_at = CASE
            WHEN attempt_count >= ? THEN strftime('%Y-%m-%dT%H:%M:%fZ','now')
            ELSE NULL
          END,
          claim_token = NULL,
          claimed_until = NULL,
          last_error_code = ?
      WHERE id = ? AND claim_token = ? AND published_at IS NULL
        AND claimed_until > strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `).bind(retryDelay, MAX_OUTBOX_ATTEMPTS, safeErrorCode(errorCode, "PUBLISH_FAILED"), eventId, claimToken).run();
    return Number(result.meta.changes ?? 0) === 1;
  }
}

export function createD1ReliabilityServices(db: D1Database): ReliabilityServices {
  return {
    idempotency: new D1IdempotencyStore(db),
    outbox: new D1OutboxStore(db),
  };
}
