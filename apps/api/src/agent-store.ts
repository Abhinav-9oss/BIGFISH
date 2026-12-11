import type { AgentRepository, ExecutableAgent } from "@bigfish/intelligence";

export class D1AgentRepository implements AgentRepository {
  constructor(private readonly db: D1Database) {}

  async get(workspaceId: string, agentId: string): Promise<ExecutableAgent | null> {
    const row = await this.db.prepare(
      "SELECT id,workspace_id,name,description,role,status FROM agents WHERE id = ? AND workspace_id = ?",
    ).bind(agentId, workspaceId).first<{
      id: string;
      workspace_id: string;
      name: string;
      description: string;
      role: string;
      status: string;
    }>();
    if (!row) return null;
    if (row.status !== "draft" && row.status !== "active" && row.status !== "paused") return null;
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      name: row.name,
      description: row.description,
      role: row.role,
      status: row.status,
    };
  }
}
