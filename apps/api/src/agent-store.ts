import type { AgentRecord, AgentRepository } from "@bigfish/contracts";

export class D1AgentRepository implements AgentRepository {
  constructor(private readonly db: D1Database) {}

  async get(workspaceId: string, agentId: string): Promise<AgentRecord | null> {
    const row = await this.db.prepare(
      "SELECT id,workspace_id,name,description,role,status,configuration_json FROM agents WHERE id = ? AND workspace_id = ?",
    ).bind(agentId, workspaceId).first<{
      id: string;
      workspace_id: string;
      name: string;
      description: string;
      role: string;
      status: string;
      configuration_json: string;
    }>();
    if (!row) return null;
    if (row.status !== "draft" && row.status !== "active" && row.status !== "paused") return null;
    let config:Record<string,unknown>={};
    try { config=JSON.parse(row.configuration_json) as Record<string,unknown>; } catch { /* use safe defaults */ }
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      name: row.name,
      description: row.description,
      role: row.role,
      status: row.status,
      managerAgentId: typeof config.managerAgentId === "string" ? config.managerAgentId : null,
      allowDelegation: config.allowDelegation === true,
    };
  }

  async listDirectReports(workspaceId: string, managerAgentId: string): Promise<Array<{id:string;name:string}>> {
    const rows = await this.db.prepare(
      "SELECT id,name FROM agents WHERE workspace_id=? AND status='active' AND CASE WHEN json_valid(configuration_json) THEN json_extract(configuration_json,'$.managerAgentId') ELSE NULL END=? ORDER BY created_at ASC LIMIT 20",
    ).bind(workspaceId,managerAgentId).all<{id:string;name:string}>();
    return rows.results ?? [];
  }
}
