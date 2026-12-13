import type {
  CreateProjectInput,
  CreatedProject,
  ProjectRecord,
  ProjectRepository,
} from "@bigfish/contracts";

interface ProjectRow {
  id: string;
  name: string;
  description: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export class D1ProjectRepository implements ProjectRepository {
  constructor(private readonly db: D1Database) {}

  async listForWorkspace(workspaceId: string): Promise<ProjectRecord[]> {
    const rows = await this.db.prepare(
      "SELECT id,name,description,status,created_at,updated_at FROM projects " +
      "WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 100",
    ).bind(workspaceId).all<ProjectRow>();

    return (rows.results ?? []).map((row) => ({
      id: row.id,
      workspaceId,
      name: row.name,
      description: row.description,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async createForWorkspace(input: CreateProjectInput): Promise<CreatedProject> {
    if (!input.id || !input.workspaceId || !input.createdBy ||
        !input.name.trim() || input.name.length > 80 || input.description.length > 500) {
      throw new Error("INVALID_PROJECT");
    }

    await this.db.batch([
      this.db.prepare(
        "INSERT INTO projects (id,workspace_id,name,description,created_by) VALUES (?,?,?,?,?)",
      ).bind(input.id, input.workspaceId, input.name, input.description, input.createdBy),
      this.db.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)",
      ).bind(
        crypto.randomUUID(), input.workspaceId, input.createdBy,
        "project.created", "project", input.id,
      ),
    ]);

    return {
      id: input.id,
      name: input.name,
      description: input.description,
      status: "active",
    };
  }
}
