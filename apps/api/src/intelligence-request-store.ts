import type {
  CreateIntelligenceRequestInput,
  CreateIntelligenceRequestResult,
  IntelligenceRequestRecord,
  IntelligenceRequestRepository,
} from "@bigfish/contracts";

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
      let response: unknown;
      try { response = JSON.parse(input.idempotency.responseJson); } catch { throw new Error("INVALID_IDEMPOTENCY_RESPONSE"); }
      if (!input.idempotency.key.trim() || input.idempotency.key.length > 255 ||
          !/^[a-f0-9]{64}$/i.test(input.idempotency.requestHash) ||
          input.idempotency.responseJson.length > 32000 ||
          !response || typeof response !== "object" || Array.isArray(response)) {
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
