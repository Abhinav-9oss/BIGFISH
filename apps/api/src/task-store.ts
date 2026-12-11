export interface ClaimedTask {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  title: string;
  input_json: string;
  attempt_count: number;
  max_attempts: number;
  worker_id: string;
}

export class D1TaskStore {
  constructor(private readonly db: D1Database) {}

  async claimNext(workspaceId: string, workerId: string, leaseSeconds = 90): Promise<ClaimedTask | null> {
    if (!workerId || workerId.length > 100 || !Number.isInteger(leaseSeconds) || leaseSeconds < 15 || leaseSeconds > 300) {
      throw new Error("Invalid task lease configuration");
    }

    await this.db.prepare(
      "UPDATE tasks SET status = 'queued', worker_id = NULL, locked_until = NULL, last_error = 'WORKER_LEASE_EXPIRED', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE workspace_id = ? AND status = 'running' AND locked_until IS NOT NULL AND locked_until <= datetime('now')",
    ).bind(workspaceId).run();

    const leaseId = workerId + ":" + crypto.randomUUID();
    const result = await this.db.prepare(
      "UPDATE tasks SET status = 'running', attempt_count = attempt_count + 1, worker_id = ?, locked_until = datetime('now', ?), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE workspace_id = ? AND status = 'queued' AND (scheduled_at IS NULL OR scheduled_at <= datetime('now')) " +
      "AND id = (SELECT id FROM tasks WHERE workspace_id = ? AND status = 'queued' AND (scheduled_at IS NULL OR scheduled_at <= datetime('now')) ORDER BY priority ASC, created_at ASC LIMIT 1)",
    ).bind(leaseId, "+" + leaseSeconds + " seconds", workspaceId, workspaceId).run();

    if (result.meta.changes !== 1) return null;
    const task = await this.db.prepare(
      "SELECT id,workspace_id,agent_id,title,input_json,attempt_count,max_attempts,worker_id FROM tasks WHERE workspace_id = ? AND worker_id = ? AND status = 'running' ORDER BY updated_at DESC LIMIT 1",
    ).bind(workspaceId, leaseId).first<ClaimedTask>();
    if (!task) return null;

    await this.addEvent(workspaceId, task.id, null, "task.claimed", { workerId, attempt: task.attempt_count });
    return task;
  }

  async complete(task: ClaimedTask, result: unknown): Promise<boolean> {
    const resultJson = JSON.stringify(result ?? null);
    if (resultJson.length > 20000) throw new Error("Task result exceeds the storage limit");
    const updated = await this.db.prepare(
      "UPDATE tasks SET status = 'succeeded', result_json = ?, worker_id = NULL, locked_until = NULL, last_error = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'running' AND worker_id = ?",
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
      "UPDATE tasks SET status = ?, last_error = ?, scheduled_at = CASE WHEN ? = 'queued' THEN datetime('now', '+' || ? || ' seconds') ELSE NULL END, worker_id = NULL, locked_until = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'running' AND worker_id = ?",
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

  async cancel(workspaceId: string, taskId: string, actorId: string): Promise<boolean> {
    const updated = await this.db.prepare(
      "UPDATE tasks SET status = 'cancelled', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'queued'",
    ).bind(taskId, workspaceId).run();
    if (updated.meta.changes !== 1) return false;
    await this.addEvent(workspaceId, taskId, actorId, "task.cancelled", {});
    return true;
  }

  async retry(workspaceId: string, taskId: string, actorId: string): Promise<boolean> {
    const updated = await this.db.prepare(
      "UPDATE tasks SET status = 'queued', attempt_count = 0, last_error = NULL, scheduled_at = NULL, worker_id = NULL, locked_until = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'failed'",
    ).bind(taskId, workspaceId).run();
    if (updated.meta.changes !== 1) return false;
    await this.addEvent(workspaceId, taskId, actorId, "task.retried", {});
    return true;
  }

  private async addEvent(workspaceId: string, taskId: string, actorId: string | null, eventType: string, payload: unknown): Promise<void> {
    await this.db.prepare(
      "INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) VALUES (?,?,?,?,?,?)",
    ).bind(crypto.randomUUID(), workspaceId, taskId, actorId, eventType, JSON.stringify(payload)).run();
  }
}
