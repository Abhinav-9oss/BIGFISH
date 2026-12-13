import type {
  CreateScheduleInput,
  ScheduleCreationResult,
  ScheduleRecord,
  ScheduleRepository,
} from "@bigfish/contracts";

interface ScheduleRow {
  id: string;
  agent_id: string;
  agent_name: string;
  title: string;
  interval_minutes: number;
  next_run_at: string;
  last_run_at: string | null;
  status: string;
  created_at: string;
}

function readAgentConfiguration(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class D1ScheduleRepository implements ScheduleRepository {
  constructor(private readonly db: D1Database) {}

  async listForWorkspace(workspaceId: string): Promise<ScheduleRecord[]> {
    const rows = await this.db.prepare(
      "SELECT s.id,s.agent_id,a.name AS agent_name,s.title,s.interval_minutes,s.next_run_at,s.last_run_at,s.status,s.created_at " +
      "FROM agent_schedules s JOIN agents a ON a.id=s.agent_id AND a.workspace_id=s.workspace_id " +
      "WHERE s.workspace_id=? ORDER BY s.next_run_at ASC LIMIT 100",
    ).bind(workspaceId).all<ScheduleRow>();

    return (rows.results ?? []).map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      title: row.title,
      intervalMinutes: row.interval_minutes,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      status: row.status,
      createdAt: row.created_at,
    }));
  }

  async createForWorkspace(input: CreateScheduleInput): Promise<ScheduleCreationResult> {
    if (!input.id || !input.workspaceId || !input.agentId || !input.createdBy ||
        !input.title.trim() || input.title.length > 160 || input.instructions.length > 8000 ||
        !Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 5 || input.intervalMinutes > 10080) {
      throw new Error("INVALID_SCHEDULE");
    }

    const agent = await this.db.prepare(
      "SELECT configuration_json FROM agents WHERE id=? AND workspace_id=? AND status='active'",
    ).bind(input.agentId, input.workspaceId).first<{ configuration_json: string }>();
    if (!agent) return { status: "active_agent_not_found" };
    const configuration = readAgentConfiguration(agent.configuration_json);
    if (!configuration || configuration.allowScheduling !== true) {
      return { status: "scheduling_not_allowed" };
    }

    const inputJson = JSON.stringify({ instructions: input.instructions });
    const results = await this.db.batch([
      this.db.prepare(
        "INSERT INTO agent_schedules (id,workspace_id,agent_id,created_by,title,input_json,interval_minutes,next_run_at) " +
        "SELECT ?,?,?,?,?,?,?,datetime('now','+' || ? || ' minutes') " +
        "WHERE EXISTS (SELECT 1 FROM agents WHERE id=? AND workspace_id=? AND status='active' AND configuration_json=?)",
      ).bind(
        input.id, input.workspaceId, input.agentId, input.createdBy, input.title,
        inputJson, input.intervalMinutes, input.intervalMinutes,
        input.agentId, input.workspaceId, agent.configuration_json,
      ),
      this.db.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id,metadata_json) " +
        "SELECT ?,?,?,?,?,?,? WHERE changes() = 1 AND EXISTS " +
        "(SELECT 1 FROM agent_schedules WHERE id=? AND workspace_id=?)",
      ).bind(
        crypto.randomUUID(), input.workspaceId, input.createdBy, "schedule.created",
        "schedule", input.id, JSON.stringify({ agentId: input.agentId, intervalMinutes: input.intervalMinutes }),
        input.id, input.workspaceId,
      ),
    ]);
    if (results[0]?.meta.changes !== 1) return { status: "agent_changed" };

    return {
      status: "created",
      schedule: {
        id: input.id,
        agentId: input.agentId,
        title: input.title,
        intervalMinutes: input.intervalMinutes,
        status: "active",
      },
    };
  }

  async setStatus(
    workspaceId: string,
    scheduleId: string,
    actorId: string,
    status: "active" | "paused",
  ): Promise<boolean> {
    const action = status === "active" ? "schedule.resumed" : "schedule.paused";
    const results = await this.db.batch([
      this.db.prepare(
        "UPDATE agent_schedules SET status=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=?",
      ).bind(status, scheduleId, workspaceId),
      this.db.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) " +
        "SELECT ?,?,?,?,?,? WHERE changes() = 1 AND EXISTS " +
        "(SELECT 1 FROM agent_schedules WHERE id=? AND workspace_id=? AND status=?)",
      ).bind(
        crypto.randomUUID(), workspaceId, actorId, action, "schedule", scheduleId,
        scheduleId, workspaceId, status,
      ),
    ]);
    return results[0]?.meta.changes === 1;
  }
}
