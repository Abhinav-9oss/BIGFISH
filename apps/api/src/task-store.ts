import type {
  ClaimedTask,
  CreateTaskInput,
  CreatedTask,
  TaskDetailRecord,
  TaskEventRecord,
  TaskRepository,
  TaskSummaryRecord,
} from "@bigfish/contracts";

export type { ClaimedTask } from "@bigfish/contracts";

export class D1TaskStore implements TaskRepository {
  constructor(private readonly db: D1Database) {}

  async listForWorkspace(workspaceId: string): Promise<TaskSummaryRecord[]> {
    const rows = await this.db.prepare(
      "SELECT id,agent_id,title,status,priority,attempt_count,max_attempts,last_error,parent_task_id,delegated_by_agent_id,delegation_depth,schedule_id,created_at,updated_at " +
      "FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(workspaceId).all<{
      id: string; agent_id: string | null; title: string; status: string; priority: number;
      attempt_count: number; max_attempts: number; last_error: string | null;
      parent_task_id: string | null; delegated_by_agent_id: string | null; delegation_depth: number;
      schedule_id: string | null; created_at: string; updated_at: string;
    }>();
    return (rows.results ?? []).map((row) => ({
      id: row.id, agentId: row.agent_id, title: row.title, status: row.status, priority: row.priority,
      attemptCount: row.attempt_count, maxAttempts: row.max_attempts, lastError: row.last_error,
      parentTaskId: row.parent_task_id, delegatedByAgentId: row.delegated_by_agent_id,
      delegationDepth: row.delegation_depth, scheduleId: row.schedule_id,
      createdAt: row.created_at, updatedAt: row.updated_at,
    }));
  }

  async getForWorkspace(workspaceId: string, taskId: string): Promise<TaskDetailRecord | null> {
    const row = await this.db.prepare(
      "SELECT id,status,result_json,last_error,created_at,updated_at FROM tasks WHERE id = ? AND workspace_id = ? LIMIT 1",
    ).bind(taskId, workspaceId).first<{
      id: string; status: string; result_json: string | null; last_error: string | null;
      created_at: string; updated_at: string;
    }>();
    return row ? {
      id: row.id, status: row.status, resultJson: row.result_json, lastError: row.last_error,
      createdAt: row.created_at, updatedAt: row.updated_at,
    } : null;
  }

  async listEvents(workspaceId: string, taskId: string): Promise<TaskEventRecord[] | null> {
    if (!await this.getForWorkspace(workspaceId, taskId)) return null;
    const rows = await this.db.prepare(
      "SELECT id,event_type,payload_json,created_at FROM task_events WHERE workspace_id = ? AND task_id = ? ORDER BY created_at ASC LIMIT 200",
    ).bind(workspaceId, taskId).all<{
      id: string; event_type: string; payload_json: string; created_at: string;
    }>();
    return (rows.results ?? []).map((row) => ({
      id: row.id, eventType: row.event_type, payloadJson: row.payload_json, createdAt: row.created_at,
    }));
  }

  async createForWorkspace(input: CreateTaskInput): Promise<CreatedTask | null> {
    if (!input.id || !input.workspaceId || !input.actorId || !input.title.trim() ||
        input.title.length > 160 || input.inputJson.length > 12000 ||
        !Number.isInteger(input.priority) || input.priority < 1 || input.priority > 5 ||
        input.eventPayloadJson.length > 4000) {
      throw new Error("INVALID_TASK");
    }
    const results = await this.db.batch([
      this.db.prepare(
        "INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority) " +
        "SELECT ?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (" +
        "SELECT 1 FROM agents WHERE id = ? AND workspace_id = ? AND (? = 0 OR status = 'active'))",
      ).bind(
        input.id, input.workspaceId, input.agentId, input.title, input.inputJson, input.priority,
        input.agentId, input.agentId, input.workspaceId, input.agentMustBeActive ? 1 : 0,
      ),
      this.db.prepare(
        "INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) " +
        "SELECT ?,?,?,?,?,? WHERE changes() = 1 AND EXISTS " +
        "(SELECT 1 FROM tasks WHERE id = ? AND workspace_id = ?)",
      ).bind(
        crypto.randomUUID(), input.workspaceId, input.id, input.actorId,
        input.eventType, input.eventPayloadJson, input.id, input.workspaceId,
      ),
    ]);
    if (results[0]?.meta.changes !== 1) return null;
    if (results[1]?.meta.changes !== 1) throw new Error("TASK_CREATE_EVENT_FAILED");
    return {
      id: input.id, title: input.title, agentId: input.agentId, status: "queued",
      priority: input.priority, attemptCount: 0, maxAttempts: 3,
    };
  }

  async claimNext(workspaceId: string, workerId: string, leaseSeconds = 90, requireAgentOrConcurrency: boolean | number = false): Promise<ClaimedTask | null> {
    const requireAgent = typeof requireAgentOrConcurrency === "boolean" ? requireAgentOrConcurrency : false;
    const maxConcurrentTasks = typeof requireAgentOrConcurrency === "number" ? requireAgentOrConcurrency : 1;
    if (!workerId || workerId.length > 100 || !Number.isInteger(leaseSeconds) || leaseSeconds < 15 || leaseSeconds > 300 || !Number.isInteger(maxConcurrentTasks) || maxConcurrentTasks < 1 || maxConcurrentTasks > 4) {
      throw new Error("Invalid task lease configuration");
    }

    const expired = await this.db.prepare(
      "SELECT id,attempt_count,max_attempts FROM tasks WHERE workspace_id = ? AND status = 'running' AND locked_until IS NOT NULL AND locked_until <= datetime('now') LIMIT 25",
    ).bind(workspaceId).all<{id:string;attempt_count:number;max_attempts:number}>();
    for (const row of expired.results ?? []) {
      const terminal = row.attempt_count >= row.max_attempts;
      const updated = await this.db.prepare(
        "UPDATE tasks SET status = ?, worker_id = NULL, locked_until = NULL, last_error = 'WORKER_LEASE_EXPIRED', scheduled_at = CASE WHEN ? = 'queued' THEN datetime('now','+30 seconds') ELSE NULL END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'running' AND locked_until <= datetime('now')",
      ).bind(terminal ? "failed" : "queued", terminal ? "failed" : "queued", row.id, workspaceId).run();
      if (updated.meta.changes === 1) {
        await this.addEvent(workspaceId, row.id, null, terminal ? "task.failed" : "task.lease_expired", {
          errorCode: "WORKER_LEASE_EXPIRED", retryScheduled: !terminal,
        });
      }
    }

    const leaseId = workerId + ":" + crypto.randomUUID();
    const agentFilter = requireAgent ? "AND agent_id IS NOT NULL " : "";
    const subqueryAgentFilter = requireAgent ? "AND t.agent_id IS NOT NULL " : "";
    const result = await this.db.prepare(
      "UPDATE tasks SET status = 'running', attempt_count = attempt_count + 1, worker_id = ?, locked_until = datetime('now', ?), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE workspace_id = ? AND status = 'queued' AND (scheduled_at IS NULL OR scheduled_at <= datetime('now')) " + agentFilter +
      "AND (agent_id IS NULL OR EXISTS (SELECT 1 FROM agents a WHERE a.id = tasks.agent_id AND a.workspace_id = tasks.workspace_id AND a.status = 'active')) " +
      "AND id = (SELECT t.id FROM tasks t WHERE t.workspace_id = ? AND t.status = 'queued' AND (t.scheduled_at IS NULL OR t.scheduled_at <= datetime('now')) " + subqueryAgentFilter +
      "AND (t.agent_id IS NULL OR EXISTS (SELECT 1 FROM agents a WHERE a.id = t.agent_id AND a.workspace_id = t.workspace_id AND a.status = 'active')) " +
      "AND (t.agent_id IS NULL OR (SELECT COUNT(*) FROM tasks running WHERE running.workspace_id = t.workspace_id AND running.agent_id = t.agent_id AND running.status = 'running' AND (running.locked_until IS NULL OR running.locked_until > datetime('now'))) < COALESCE((SELECT CAST(json_extract(a.configuration_json,'$.maxConcurrency') AS INTEGER) FROM agents a WHERE a.id = t.agent_id AND a.workspace_id = t.workspace_id),1)) " +
      "AND (SELECT COUNT(*) FROM tasks node_running WHERE node_running.workspace_id = t.workspace_id AND node_running.status = 'running' AND node_running.worker_id LIKE ? AND (node_running.locked_until IS NULL OR node_running.locked_until > datetime('now'))) < ? " +
      "ORDER BY t.priority ASC, t.created_at ASC LIMIT 1)",
    ).bind(leaseId, "+" + leaseSeconds + " seconds", workspaceId, workspaceId, workerId + ":%", maxConcurrentTasks).run();

    if (result.meta.changes !== 1) return null;
    const task = await this.db.prepare(
      "SELECT id,workspace_id,agent_id,title,input_json,attempt_count,max_attempts,worker_id,delegation_depth,parent_task_id FROM tasks WHERE workspace_id = ? AND worker_id = ? AND status = 'running' ORDER BY updated_at DESC LIMIT 1",
    ).bind(workspaceId, leaseId).first<ClaimedTask>();
    if (!task) return null;

    await this.addEvent(workspaceId, task.id, null, "task.claimed", { workerId, attempt: task.attempt_count });
    return task;
  }

  async complete(task: ClaimedTask, result: unknown): Promise<boolean> {
    const resultJson = JSON.stringify(result ?? null);
    if (resultJson.length > 20000) throw new Error("Task result exceeds the storage limit");
    const updated = await this.db.prepare(
      "UPDATE tasks SET status = 'succeeded', result_json = ?, worker_id = NULL, locked_until = NULL, last_error = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'running' AND worker_id = ? AND locked_until > datetime('now')",
    ).bind(resultJson, task.id, task.workspace_id, task.worker_id).run();
    if (updated.meta.changes !== 1) return false;
    await this.addEvent(task.workspace_id, task.id, null, "task.succeeded", { workerId: task.worker_id });
    return true;
  }

  async fail(task: ClaimedTask, errorCode: string): Promise<"retry_scheduled" | "failed" | "lease_lost"> {
    const safeCode = errorCode.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 80) || "EXECUTION_FAILED";
    const nextStatus = task.attempt_count >= task.max_attempts ? "failed" : "queued";
    const delaySeconds = Math.min(300, 15 * 2 ** Math.min(task.attempt_count - 1, 4));
    const updated = await this.db.prepare(
      "UPDATE tasks SET status = ?, last_error = ?, scheduled_at = CASE WHEN ? = 'queued' THEN datetime('now', '+' || ? || ' seconds') ELSE NULL END, worker_id = NULL, locked_until = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'running' AND worker_id = ? AND locked_until > datetime('now')",
    ).bind(
      nextStatus, safeCode, nextStatus, delaySeconds,
      task.id, task.workspace_id, task.worker_id,
    ).run();
    if (updated.meta.changes !== 1) return "lease_lost";
    await this.addEvent(task.workspace_id, task.id, null, nextStatus === "queued" ? "task.retry_scheduled" : "task.failed", {
      workerId: task.worker_id, errorCode: safeCode, nextAttempt: nextStatus === "queued" ? task.attempt_count + 1 : null,
    });
    return nextStatus === "queued" ? "retry_scheduled" : "failed";
  }

  async createDelegated(parent: ClaimedTask, agentId: string, title: string, instructions: string, delegationKey: string): Promise<string | null> {
    if (parent.delegation_depth >= 3 || !title.trim() || title.length > 160 || instructions.length > 8000 || !delegationKey) return null;
    const id = crypto.randomUUID();
    const inputJson = JSON.stringify({ instructions });
    const inserted = await this.db.prepare(
      "INSERT OR IGNORE INTO tasks (id,workspace_id,agent_id,title,input_json,priority,parent_task_id,delegated_by_agent_id,delegation_depth,delegation_key) " +
      "SELECT ?,?,?,?,?,?, ?,?,?,? WHERE EXISTS (SELECT 1 FROM agents WHERE id = ? AND workspace_id = ? AND status = 'active')",
    ).bind(
      id, parent.workspace_id, agentId, title.trim(), inputJson, 2,
      parent.id, parent.agent_id, parent.delegation_depth + 1, delegationKey,
      agentId, parent.workspace_id,
    ).run();
    if (inserted.meta.changes === 1) {
      await this.addEvent(parent.workspace_id, id, null, "task.delegated", {
        parentTaskId: parent.id, delegatedByAgentId: parent.agent_id,
      });
      return id;
    }
    const existing = await this.db.prepare(
      "SELECT id FROM tasks WHERE workspace_id = ? AND parent_task_id = ? AND delegation_key = ? LIMIT 1",
    ).bind(parent.workspace_id, parent.id, delegationKey).first<{id:string}>();
    return existing?.id ?? null;
  }

  async cancel(workspaceId: string, taskId: string, actorId: string): Promise<boolean> {
    const results = await this.db.batch([
      this.db.prepare(
        "UPDATE tasks SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'queued'",
      ).bind(taskId, workspaceId),
      this.db.prepare(
        "INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) " +
        "SELECT ?,?,?,?,?,? WHERE changes() = 1 AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND workspace_id = ? AND status = 'cancelled')",
      ).bind(crypto.randomUUID(), workspaceId, taskId, actorId, "task.cancelled", "{}", taskId, workspaceId),
    ]);
    if (results[0]?.meta.changes !== 1) return false;
    if (results[1]?.meta.changes !== 1) throw new Error("TASK_CANCEL_EVENT_FAILED");
    return true;
  }

  async retry(workspaceId: string, taskId: string, actorId: string): Promise<boolean> {
    const results = await this.db.batch([
      this.db.prepare(
        "UPDATE tasks SET status = 'queued', attempt_count = 0, last_error = NULL, scheduled_at = NULL, worker_id = NULL, locked_until = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'failed'",
      ).bind(taskId, workspaceId),
      this.db.prepare(
        "INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) " +
        "SELECT ?,?,?,?,?,? WHERE changes() = 1 AND EXISTS (SELECT 1 FROM tasks WHERE id = ? AND workspace_id = ? AND status = 'queued')",
      ).bind(crypto.randomUUID(), workspaceId, taskId, actorId, "task.retried", "{}", taskId, workspaceId),
    ]);
    if (results[0]?.meta.changes !== 1) return false;
    if (results[1]?.meta.changes !== 1) throw new Error("TASK_RETRY_EVENT_FAILED");
    return true;
  }

  private async addEvent(workspaceId: string, taskId: string, actorId: string | null, eventType: string, payload: unknown): Promise<void> {
    await this.db.prepare(
      "INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) VALUES (?,?,?,?,?,?)",
    ).bind(crypto.randomUUID(), workspaceId, taskId, actorId, eventType, JSON.stringify(payload)).run();
  }
}