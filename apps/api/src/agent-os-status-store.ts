import type {
  AgentOSStatusRepository,
  AgentOSWorkspaceSnapshot,
} from "@bigfish/contracts";

export class D1AgentOSStatusRepository implements AgentOSStatusRepository {
  constructor(private readonly db: D1Database) {}

  async getWorkspaceSnapshot(workspaceId: string): Promise<AgentOSWorkspaceSnapshot> {
    const [agentRows, taskRows, eventRows, scheduleRows] = await Promise.all([
      this.db.prepare(
        "SELECT id,name,description,role,status,created_at," +
        "json_extract(configuration_json, '$.managerAgentId') AS manager_agent_id," +
        "COALESCE(json_extract(configuration_json, '$.allowDelegation'),0) AS allow_delegation," +
        "COALESCE(json_extract(configuration_json, '$.allowScheduling'),0) AS allow_scheduling," +
        "COALESCE(json_extract(configuration_json, '$.maxConcurrency'),1) AS max_concurrency " +
        "FROM agents WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50",
      ).bind(workspaceId).all<{
        id: string; name: string; description: string; role: string; status: string;
        created_at: string; manager_agent_id: string | null;
        allow_delegation: number | boolean; allow_scheduling: number | boolean; max_concurrency: number;
      }>(),
      this.db.prepare(
        "SELECT status,COUNT(*) AS total FROM tasks WHERE workspace_id = ? GROUP BY status",
      ).bind(workspaceId).all<{ status: string; total: number }>(),
      this.db.prepare(
        "SELECT e.id,e.event_type,e.created_at,t.title FROM task_events e " +
        "JOIN tasks t ON t.id = e.task_id AND t.workspace_id = e.workspace_id " +
        "WHERE e.workspace_id = ? ORDER BY e.created_at DESC LIMIT 12",
      ).bind(workspaceId).all<{
        id: string; event_type: string; created_at: string; title: string;
      }>(),
      this.db.prepare(
        "SELECT id,agent_id,title,interval_minutes,next_run_at,last_run_at,status " +
        "FROM agent_schedules WHERE workspace_id = ? ORDER BY next_run_at ASC LIMIT 50",
      ).bind(workspaceId).all<{
        id: string; agent_id: string; title: string; interval_minutes: number;
        next_run_at: string; last_run_at: string | null; status: string;
      }>(),
    ]);

    return {
      agents: (agentRows.results ?? []).map((row) => {
        const concurrency = Number(row.max_concurrency);
        return {
          id: row.id,
          name: row.name,
          description: row.description,
          role: row.role,
          status: row.status,
          createdAt: row.created_at,
          managerAgentId: row.manager_agent_id,
          allowDelegation: row.allow_delegation === true || row.allow_delegation === 1,
          allowScheduling: row.allow_scheduling === true || row.allow_scheduling === 1,
          maxConcurrency: Number.isInteger(concurrency) ? Math.min(5, Math.max(1, concurrency)) : 1,
        };
      }),
      taskCounts: taskRows.results ?? [],
      recentEvents: (eventRows.results ?? []).map((row) => ({
        id: row.id, eventType: row.event_type, createdAt: row.created_at, title: row.title,
      })),
      schedules: (scheduleRows.results ?? []).map((row) => ({
        id: row.id, agentId: row.agent_id, title: row.title, intervalMinutes: row.interval_minutes,
        nextRunAt: row.next_run_at, lastRunAt: row.last_run_at, status: row.status,
      })),
    };
  }
}
