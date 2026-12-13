import type {
  AppendOutboxEventInput,
  BeginIdempotencyInput,
  BeginIdempotencyResult,
  ClaimedOutboxEvent,
  IdempotencyStore,
  OutboxStore,
} from "@bigfish/contracts";

interface IdempotencyRow {
  request_hash: string;
  response_json: string | null;
  status: string;
}

interface OutboxRow {
  id: string;
  workspace_id: string;
  event_type: string;
  event_version: number;
  aggregate_type: string;
  aggregate_id: string;
  payload_json: string;
  attempt_count: number;
  claim_token: string;
}

function isSafeJson(value: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return false; }
  let nodes = 0;
  const sensitiveKey = (key: string): boolean => {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
    return ["password", "passwd", "secret", "authorization", "cookie", "apikey", "credential", "privatekey"].some((part) => normalized.includes(part)) || normalized.endsWith("token");
  };
  const visit = (item: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > 1000 || depth > 8) return false;
    if (typeof item === "string") return item.length <= 16000 && !/(?:\bBearer\s+[A-Za-z0-9._~+/-]{8,}|(["']?(?:password|passwd|secret|token|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^"'\s,;}]+)/i.test(item);
    if (item === null || typeof item === "boolean") return true;
    if (typeof item === "number") return Number.isFinite(item);
    if (Array.isArray(item)) return item.every((entry) => visit(entry, depth + 1));
    if (typeof item === "object") {
      return Object.entries(item as Record<string, unknown>).every(
        ([key, child]) => !sensitiveKey(key) && visit(child, depth + 1),
      );
    }
    return false;
  };
  return visit(parsed, 0);
}

export class D1IdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: D1Database) {}

  async begin(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult> {
    const expiry = Date.parse(input.expiresAt);
    if (!input.id || !input.workspaceId || !input.key.trim() || input.key.length > 255 ||
        !/^[a-f0-9]{64}$/i.test(input.requestHash) ||
        !Number.isFinite(expiry) || expiry <= Date.now()) {
      throw new Error("INVALID_IDEMPOTENCY_REQUEST");
    }
    const results = await this.db.batch([
      this.db.prepare(
        "DELETE FROM idempotency_records WHERE workspace_id=? AND idempotency_key=? AND expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      ).bind(input.workspaceId, input.key),
      this.db.prepare(
        "INSERT OR IGNORE INTO idempotency_records (id,workspace_id,idempotency_key,request_hash,status,expires_at) VALUES (?,?,?,?,'pending',?)",
      ).bind(input.id, input.workspaceId, input.key, input.requestHash.toLowerCase(), new Date(expiry).toISOString()),
    ]);
    if (results[1]?.meta.changes === 1) return { status: "started" };

    const row = await this.db.prepare(
      "SELECT request_hash,response_json,status FROM idempotency_records WHERE workspace_id=? AND idempotency_key=? LIMIT 1",
    ).bind(input.workspaceId, input.key).first<IdempotencyRow>();
    if (!row) throw new Error("IDEMPOTENCY_RECORD_UNAVAILABLE");
    if (row.request_hash.toLowerCase() !== input.requestHash.toLowerCase()) return { status: "key_conflict" };
    if (row.status === "completed" && row.response_json !== null && isSafeJson(row.response_json)) {
      return { status: "replay", responseJson: row.response_json };
    }
    if (row.status === "pending") return { status: "in_progress" };
    return { status: "failed" };
  }

  async complete(workspaceId: string, key: string, requestHash: string, responseJson: string): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/i.test(requestHash) || responseJson.length > 32000 || !isSafeJson(responseJson)) {
      throw new Error("INVALID_IDEMPOTENCY_RESPONSE");
    }
    const result = await this.db.prepare(
      "UPDATE idempotency_records SET status='completed',response_json=? " +
      "WHERE workspace_id=? AND idempotency_key=? AND request_hash=? AND status='pending' " +
      "AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')",
    ).bind(responseJson, workspaceId, key, requestHash.toLowerCase()).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async fail(workspaceId: string, key: string, requestHash: string): Promise<boolean> {
    if (!/^[a-f0-9]{64}$/i.test(requestHash)) throw new Error("INVALID_IDEMPOTENCY_REQUEST");
    const result = await this.db.prepare(
      "UPDATE idempotency_records SET status='failed',response_json=NULL " +
      "WHERE workspace_id=? AND idempotency_key=? AND request_hash=? AND status='pending' " +
      "AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')",
    ).bind(workspaceId, key, requestHash.toLowerCase()).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async expire(): Promise<number> {
    const result = await this.db.prepare(
      "DELETE FROM idempotency_records WHERE expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
    ).run();
    return Number(result.meta.changes ?? 0);
  }
}

export class D1OutboxStore implements OutboxStore {
  constructor(private readonly db: D1Database) {}

  async append(input: AppendOutboxEventInput): Promise<boolean> {
    if (!input.id || !input.workspaceId || !input.eventType || input.eventType.length > 120 ||
        !Number.isInteger(input.eventVersion) || input.eventVersion < 1 ||
        !input.aggregateType || input.aggregateType.length > 80 ||
        !input.aggregateId || input.aggregateId.length > 120 ||
        input.payloadJson.length > 48000 || !isSafeJson(input.payloadJson)) {
      throw new Error("INVALID_OUTBOX_EVENT");
    }
    const result = await this.db.prepare(
      "INSERT OR IGNORE INTO outbox_events (id,workspace_id,event_type,event_version,aggregate_type,aggregate_id,payload_json) " +
      "VALUES (?,?,?,?,?,?,?)",
    ).bind(
      input.id, input.workspaceId, input.eventType, input.eventVersion,
      input.aggregateType, input.aggregateId, input.payloadJson,
    ).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async claimReady(workerId: string, limit: number, leaseSeconds: number): Promise<ClaimedOutboxEvent[]> {
    if (!workerId || workerId.length > 100 || !Number.isInteger(limit) || limit < 1 || limit > 50 ||
        !Number.isInteger(leaseSeconds) || leaseSeconds < 15 || leaseSeconds > 300) {
      throw new Error("INVALID_OUTBOX_LEASE");
    }
    const token = workerId + ":" + crypto.randomUUID();
    await this.db.prepare(
      "UPDATE outbox_events SET claim_token=?,claimed_until=datetime('now','+' || ? || ' seconds'),attempt_count=attempt_count+1 " +
      "WHERE id IN (SELECT id FROM outbox_events WHERE published_at IS NULL AND dead_lettered_at IS NULL " +
      "AND (next_attempt_at IS NULL OR next_attempt_at<=datetime('now')) " +
      "AND (claimed_until IS NULL OR claimed_until<=datetime('now')) ORDER BY created_at ASC,id ASC LIMIT ?)",
    ).bind(token, leaseSeconds, limit).run();

    const rows = await this.db.prepare(
      "SELECT id,workspace_id,event_type,event_version,aggregate_type,aggregate_id,payload_json,attempt_count,claim_token " +
      "FROM outbox_events WHERE claim_token=? AND published_at IS NULL AND dead_lettered_at IS NULL ORDER BY created_at ASC,id ASC",
    ).bind(token).all<OutboxRow>();
    return (rows.results ?? []).map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      eventType: row.event_type,
      eventVersion: row.event_version,
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      payloadJson: row.payload_json,
      attemptCount: row.attempt_count,
      claimToken: row.claim_token,
    }));
  }

  async markPublished(eventId: string, claimToken: string): Promise<boolean> {
    const result = await this.db.prepare(
      "UPDATE outbox_events SET published_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),claim_token=NULL,claimed_until=NULL,last_error_code=NULL " +
      "WHERE id=? AND claim_token=? AND published_at IS NULL AND dead_lettered_at IS NULL AND claimed_until>datetime('now')",
    ).bind(eventId, claimToken).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async retry(
    eventId: string,
    claimToken: string,
    errorCode: string,
    delaySeconds: number,
    maxAttempts: number,
  ): Promise<"retry_scheduled" | "dead_lettered" | "lease_lost"> {
    if (!Number.isInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > 3600 ||
        !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw new Error("INVALID_OUTBOX_RETRY_POLICY");
    }
    const row = await this.db.prepare(
      "SELECT attempt_count FROM outbox_events WHERE id=? AND claim_token=? AND published_at IS NULL AND dead_lettered_at IS NULL AND claimed_until>datetime('now')",
    ).bind(eventId, claimToken).first<{ attempt_count: number }>();
    if (!row) return "lease_lost";
    const dead = row.attempt_count >= maxAttempts;
    const safeCode = errorCode.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 80) || "DELIVERY_FAILED";
    const result = await this.db.prepare(
      "UPDATE outbox_events SET dead_lettered_at=CASE WHEN ?=1 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE NULL END," +
      "next_attempt_at=CASE WHEN ?=1 THEN NULL ELSE datetime('now','+' || ? || ' seconds') END," +
      "last_error_code=?,claim_token=NULL,claimed_until=NULL " +
      "WHERE id=? AND claim_token=? AND published_at IS NULL AND dead_lettered_at IS NULL AND claimed_until>datetime('now')",
    ).bind(dead ? 1 : 0, dead ? 1 : 0, delaySeconds, safeCode, eventId, claimToken).run();
    if (Number(result.meta.changes ?? 0) !== 1) return "lease_lost";
    return dead ? "dead_lettered" : "retry_scheduled";
  }
}
