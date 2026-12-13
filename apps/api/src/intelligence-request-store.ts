import type {
  CreateIntelligenceRequestInput,
  CreateIntelligenceRequestResult,
  IntelligenceRequestRecord,
  IntelligenceRequestRepository,
} from "@bigfish/contracts";

function isSafeReplayResponse(raw: string): boolean {
  if (raw.length > 32000) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return false; }
  let nodes = 0;
  const visit = (value: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > 1000 || depth > 8) return false;
    if (typeof value === "string") return value.length <= 16000 && !/(?:\bBearer\s+[A-Za-z0-9._~+/-]{8,}|(["']?(?:password|passwd|secret|token|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^"'\s,;}]+)/i.test(value);
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (Array.isArray(value)) return value.every((item) => visit(item, depth + 1));
    if (typeof value === "object") {
      return Object.entries(value as Record<string, unknown>).every(([key, child]) => {
        const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
        const sensitive = ["password", "passwd", "secret", "authorization", "cookie", "apikey", "credential", "privatekey"]
          .some((part) => normalized.includes(part)) || normalized.endsWith("token");
        return !sensitive && visit(child, depth + 1);
      });
    }
    return false;
  };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const envelope = parsed as Record<string, unknown>;
  return Number.isInteger(envelope.status) && Number(envelope.status) >= 200 &&
    Number(envelope.status) <= 299 && Boolean(envelope.body) &&
    typeof envelope.body === "object" && !Array.isArray(envelope.body) && visit(parsed, 0);
}

interface IntelligenceTaskRow {
  id: string;
  status: string;
  result_json: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export class D1IntelligenceRequestRepository implements IntelligenceRequestRepository {
  constructor(private readonly db: D1Database) {}

  async getForWorkspace(workspaceId: string, taskId: string): Promise<IntelligenceRequestRecord | null> {
    if (!workspaceId || !taskId || taskId.length > 120) throw new Error("INVALID_INTELLIGENCE_REQUEST_ID");
    const row = await this.db.prepare(
      "SELECT id,status,result_json,last_error,created_at,updated_at FROM tasks " +
      "WHERE id=? AND workspace_id=? LIMIT 1",
    ).bind(taskId, workspaceId).first<IntelligenceTaskRow>();
    if (!row) return null;
    return {
      id: row.id,
      status: row.status,
      resultJson: row.result_json,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async createForWorkspace(input: CreateIntelligenceRequestInput): Promise<CreateIntelligenceRequestResult> {
    if (!input.id || !input.workspaceId || !input.agentId || !input.actorId ||
        !input.title.trim() || input.title.length > 160 ||
        !input.instructions.trim() || input.instructions.length > 12000 ||
        !["chat", "analysis", "coding", "agent"].includes(input.taskType)) {
      throw new Error("INVALID_INTELLIGENCE_REQUEST");
    }
    if (input.idempotency) {
      if (!input.idempotency.key.trim() || input.idempotency.key.length > 255 ||
          !/^[a-f0-9]{64}$/i.test(input.idempotency.requestHash) ||
          !isSafeReplayResponse(input.idempotency.responseJson)) {
        throw new Error("INVALID_IDEMPOTENCY_REQUEST");
      }
    }

    const eventId = crypto.randomUUID();
    const taskEventId = crypto.randomUUID();
    const inputJson = JSON.stringify({ instructions: input.instructions, taskType: input.taskType });
    const eventPayload = JSON.stringify({
      taskId: input.id, agentId: input.agentId, taskType: input.taskType,
    });
    const taskEvent = this.db.prepare(
      "INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) " +
      "SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=?)",
    ).bind(taskEventId, input.workspaceId, input.id, input.actorId,
      "intelligence.request_queued", JSON.stringify({ agentId: input.agentId, taskType: input.taskType }),
      input.id, input.workspaceId);
    const outboxEvent = this.db.prepare(
      "INSERT INTO outbox_events (id,workspace_id,event_type,event_version,aggregate_type,aggregate_id,payload_json) " +
      "SELECT ?,?, 'intelligence.request_queued',1,'task',?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=?)",
    ).bind(eventId, input.workspaceId, input.id, eventPayload, input.id, input.workspaceId);

    if (input.idempotency) {
      const results = await this.db.batch([
        this.db.prepare(
          "INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority) " +
          "SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM idempotency_records " +
          "WHERE workspace_id=? AND idempotency_key=? AND request_hash=? AND status='pending' " +
          "AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
          "AND EXISTS (SELECT 1 FROM agents WHERE id=? AND workspace_id=? AND status='active')",
        ).bind(input.id, input.workspaceId, input.agentId, input.title, inputJson, 3,
          input.workspaceId, input.idempotency.key, input.idempotency.requestHash.toLowerCase(),
          input.agentId, input.workspaceId),
        taskEvent,
        outboxEvent,
        this.db.prepare(
          "UPDATE idempotency_records SET status='completed',response_json=? " +
          "WHERE workspace_id=? AND idempotency_key=? AND request_hash=? AND status='pending' " +
          "AND EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=?) " +
          "AND EXISTS (SELECT 1 FROM task_events WHERE id=? AND workspace_id=? AND task_id=?) " +
          "AND EXISTS (SELECT 1 FROM outbox_events WHERE id=? AND workspace_id=? AND aggregate_id=?)",
        ).bind(input.idempotency.responseJson, input.workspaceId, input.idempotency.key,
          input.idempotency.requestHash.toLowerCase(), input.id, input.workspaceId,
          taskEventId, input.workspaceId, input.id, eventId, input.workspaceId, input.id),
      ]);
      if (Number(results[0]?.meta.changes ?? 0) !== 1) {
        const agent = await this.db.prepare(
          "SELECT id FROM agents WHERE id=? AND workspace_id=? AND status='active' LIMIT 1",
        ).bind(input.agentId, input.workspaceId).first<{ id: string }>();
        return agent ? { status: "idempotency_record_unavailable" } : { status: "agent_not_found" };
      }
      if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
        throw new Error("INTELLIGENCE_REQUEST_TRANSACTION_INCOMPLETE");
      }
      return { status: "created" };
    }

    const results = await this.db.batch([
      this.db.prepare(
        "INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority) " +
        "SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM agents WHERE id=? AND workspace_id=? AND status='active')",
      ).bind(input.id, input.workspaceId, input.agentId, input.title, inputJson, 3,
        input.agentId, input.workspaceId),
      taskEvent,
      outboxEvent,
    ]);
    if (Number(results[0]?.meta.changes ?? 0) !== 1) return { status: "agent_not_found" };
    if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
      throw new Error("INTELLIGENCE_REQUEST_TRANSACTION_INCOMPLETE");
    }
    return { status: "created" };
  }
}
