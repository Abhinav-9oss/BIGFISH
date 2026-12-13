import type { AgentOsStatusRepository, AgentOsStatusSnapshot } from "@bigfish/contracts";

interface AgentRow {
  id: string;
  name: string;
  description: string;
  role: string;
  status: string;
  created_at: string;
  manager_agent_id: string | null;
  allow_delegation: number | boolean;
  allow_scheduling: number | boolean;
  max_concurrency: number;
}
interface TaskCountRow { status: string; total: number; }
interface EventRow { id: string; event_type: string; created_at: string; title: string; }
interface ScheduleRow {
  id: string; agent_id: string; title: string; interval_minutes: number;
  next_run_at: string; last_run_at: string | null; status: string;
}
interface RuntimeRow {
  status: string; model_id: string | null; model_ready: number | boolean;
  available_memory_mb: number | null; last_checked_at: string | null; last_error_code: string | null;
}

export class D1AgentOsStatusRepository implements AgentOsStatusRepository {
  constructor(private readonly db: D1Database) {}

  async getWorkspaceStatus(workspaceId: string): Promise<AgentOsStatusSnapshot> {
    if (!workspaceId || workspaceId.length > 120) throw new Error("INVALID_WORKSPACE_ID");
    const [agentRows, taskRows, eventRows, scheduleRows, runtimeHeartbeat] = await Promise.all([
      this.db.prepare(
        "SELECT id,name,description,role,status,created_at," +
        "CASE WHEN json_valid(configuration_json) THEN json_extract(configuration_json,'$.managerAgentId') ELSE NULL END AS manager_agent_id," +
        "COALESCE(CASE WHEN json_valid(configuration_json) THEN json_extract(configuration_json,'$.allowDelegation') ELSE NULL END,0) AS allow_delegation," +
        "COALESCE(CASE WHEN json_valid(configuration_json) THEN json_extract(configuration_json,'$.allowScheduling') ELSE NULL END,0) AS allow_scheduling," +
        "COALESCE(CASE WHEN json_valid(configuration_json) THEN json_extract(configuration_json,'$.maxConcurrency') ELSE NULL END,1) AS max_concurrency " +
        "FROM agents WHERE workspace_id=? ORDER BY created_at DESC LIMIT 50",
      ).bind(workspaceId).all<AgentRow>(),
      this.db.prepare(
        "SELECT status,COUNT(*) AS total FROM tasks WHERE workspace_id=? GROUP BY status",
      ).bind(workspaceId).all<TaskCountRow>(),
      this.db.prepare(
        "SELECT e.id,e.event_type,e.created_at,t.title FROM task_events e " +
        "JOIN tasks t ON t.id=e.task_id AND t.workspace_id=e.workspace_id " +
        "WHERE e.workspace_id=? ORDER BY e.created_at DESC LIMIT 12",
      ).bind(workspaceId).all<EventRow>(),
      this.db.prepare(
        "SELECT id,agent_id,title,interval_minutes,next_run_at,last_run_at,status " +
        "FROM agent_schedules WHERE workspace_id=? ORDER BY next_run_at ASC LIMIT 50",
      ).bind(workspaceId).all<ScheduleRow>(),
      this.db.prepare(
        "SELECT status,model_id,model_ready,available_memory_mb,last_checked_at,last_error_code " +
        "FROM agent_runtime_heartbeats WHERE id='primary' LIMIT 1",
      ).first<RuntimeRow>(),
    ]);

    const counts = { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
    for (const row of taskRows.results ?? []) {
      if (Object.prototype.hasOwnProperty.call(counts, row.status)) {
        counts[row.status as keyof typeof counts] = Math.max(0, Number(row.total) || 0);
      }
    }

    return {
      agents: (agentRows.results ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        role: row.role,
        status: row.status,
        createdAt: row.created_at,
        managerAgentId: row.manager_agent_id,
        allowDelegation: Boolean(Number(row.allow_delegation)),
        allowScheduling: Boolean(Number(row.allow_scheduling)),
        maxConcurrency: Number.isInteger(Number(row.max_concurrency))
          ? Math.min(5, Math.max(1, Number(row.max_concurrency))) : 1,
      })),
      tasks: counts,
      schedules: (scheduleRows.results ?? []).map((row) => ({
        id: row.id,
        agentId: row.agent_id,
        title: row.title,
        intervalMinutes: row.interval_minutes,
        nextRunAt: row.next_run_at,
        lastRunAt: row.last_run_at,
        status: row.status,
      })),
      recentEvents: (eventRows.results ?? []).map((row) => ({
        id: row.id,
        eventType: row.event_type,
        createdAt: row.created_at,
        title: row.title,
      })),
      runtimeHeartbeat: runtimeHeartbeat ? {
        status: runtimeHeartbeat.status,
        modelId: runtimeHeartbeat.model_id,
        modelReady: Boolean(Number(runtimeHeartbeat.model_ready)),
        availableMemoryMb: runtimeHeartbeat.available_memory_mb,
        lastCheckedAt: runtimeHeartbeat.last_checked_at,
        lastErrorCode: runtimeHeartbeat.last_error_code,
      } : null,
    };
  }
}
