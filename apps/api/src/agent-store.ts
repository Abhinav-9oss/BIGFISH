import type {
  AgentDirectReport,
  AgentListRecord,
  AgentPolicy,
  AgentPolicyUpdateResult,
  AgentRecord,
  AgentRepository,
  CreateAgentInput,
  CreatedAgent,
} from "@bigfish/contracts";

interface AgentRow {
  id: string;
  name: string;
  description: string;
  role: string;
  status: string;
  created_at: string;
  configuration_json: string;
}

function readConfiguration(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizedConcurrency(value: unknown): number {
  return Number.isInteger(value) ? Math.min(5, Math.max(1, Number(value))) : 1;
}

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
    const config = readConfiguration(row.configuration_json) ?? {};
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

  async listDirectReports(workspaceId: string, managerAgentId: string): Promise<AgentDirectReport[]> {
    const rows = await this.db.prepare(
      "SELECT id,name FROM agents WHERE workspace_id=? AND status='active' AND json_extract(configuration_json,'$.managerAgentId')=? ORDER BY created_at ASC LIMIT 20",
    ).bind(workspaceId, managerAgentId).all<AgentDirectReport>();
    return rows.results ?? [];
  }

  async listForWorkspace(workspaceId: string): Promise<AgentListRecord[]> {
    const rows = await this.db.prepare(
      "SELECT id,name,description,role,status,created_at,configuration_json FROM agents " +
      "WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(workspaceId).all<AgentRow>();

    return (rows.results ?? []).flatMap((row) => {
      if (row.status !== "draft" && row.status !== "active" && row.status !== "paused") return [];
      const config = readConfiguration(row.configuration_json) ?? {};
      return [{
        id: row.id,
        name: row.name,
        description: row.description,
        role: row.role,
        status: row.status,
        createdAt: row.created_at,
        managerAgentId: typeof config.managerAgentId === "string" ? config.managerAgentId : null,
        allowDelegation: config.allowDelegation === true,
        allowScheduling: config.allowScheduling === true,
        maxConcurrency: normalizedConcurrency(config.maxConcurrency),
      }];
    });
  }

  async createForWorkspace(input: CreateAgentInput): Promise<CreatedAgent | null> {
    if (!input.id || !input.workspaceId || !input.createdBy || !input.name.trim() || input.name.length > 60 ||
        input.description.length > 500 || !/^[a-z0-9_-]{2,30}$/i.test(input.role) ||
        !Number.isInteger(input.maxConcurrency) || input.maxConcurrency < 1 || input.maxConcurrency > 5) {
      throw new Error("INVALID_AGENT");
    }
    const configuration = JSON.stringify({
      managerAgentId: input.managerAgentId,
      allowDelegation: input.allowDelegation,
      allowScheduling: input.allowScheduling,
      maxConcurrency: input.maxConcurrency,
    });
    // Keep agent creation and its audit evidence in one provider transaction.
    // The audit row is conditional on the successful workspace-scoped insert.
    const results = await this.db.batch([
      this.db.prepare(
        "INSERT INTO agents (id,workspace_id,name,description,role,configuration_json,status) " +
        "SELECT ?,?,?,?,?,?,'draft' WHERE ? IS NULL OR EXISTS " +
        "(SELECT 1 FROM agents WHERE id = ? AND workspace_id = ?)",
      ).bind(
        input.id, input.workspaceId, input.name, input.description, input.role, configuration,
        input.managerAgentId, input.managerAgentId, input.workspaceId,
      ),
      this.db.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) " +
        "SELECT ?,?,?,?,?,? WHERE changes() = 1 AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND workspace_id = ?)",
      ).bind(
        crypto.randomUUID(), input.workspaceId, input.createdBy,
        "agent.created", "agent", input.id, input.id, input.workspaceId,
      ),
    ]);
    if (results[0]?.meta.changes !== 1) return null;
    if (results[1]?.meta.changes !== 1) throw new Error("AGENT_CREATE_AUDIT_FAILED");

    return {
      id: input.id,
      name: input.name,
      description: input.description,
      role: input.role,
      managerAgentId: input.managerAgentId,
      allowDelegation: input.allowDelegation,
      allowScheduling: input.allowScheduling,
      maxConcurrency: input.maxConcurrency,
      status: "draft",
    };
  }

  async updatePolicy(
    workspaceId: string,
    agentId: string,
    actorId: string,
    policy: AgentPolicy,
  ): Promise<AgentPolicyUpdateResult> {
    const row = await this.db.prepare(
      "SELECT configuration_json FROM agents WHERE id = ? AND workspace_id = ?",
    ).bind(agentId, workspaceId).first<{ configuration_json: string }>();
    if (!row) return "not_found";
    const config = readConfiguration(row.configuration_json);
    if (!config) return "invalid_configuration";

    const updatedConfig = {
      ...config,
      allowDelegation: policy.allowDelegation,
      allowScheduling: policy.allowScheduling,
      maxConcurrency: policy.maxConcurrency,
    };
    const updatedJson = JSON.stringify(updatedConfig);
    const results = await this.db.batch([
      this.db.prepare(
        "UPDATE agents SET configuration_json=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
        "WHERE id=? AND workspace_id=? AND configuration_json=?",
      ).bind(updatedJson, agentId, workspaceId, row.configuration_json),
      this.db.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id,metadata_json) " +
        "SELECT ?,?,?,?,?,?,? WHERE changes() = 1 AND EXISTS (SELECT 1 FROM agents WHERE id=? AND workspace_id=? AND configuration_json=?)",
      ).bind(
        crypto.randomUUID(), workspaceId, actorId, "agent.policy_updated", "agent", agentId, updatedJson,
        agentId, workspaceId, updatedJson,
      ),
    ]);
    return results[0]?.meta.changes === 1 ? "updated" : "conflict";
  }

  async setStatus(
    workspaceId: string,
    agentId: string,
    actorId: string,
    status: "active" | "paused",
  ): Promise<boolean> {
    const action = status === "active" ? "agent.activated" : "agent.paused";
    const results = await this.db.batch([
      this.db.prepare(
        "UPDATE agents SET status = ? WHERE id = ? AND workspace_id = ?",
      ).bind(status, agentId, workspaceId),
      this.db.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) " +
        "SELECT ?,?,?,?,?,? WHERE changes() = 1 AND EXISTS (SELECT 1 FROM agents WHERE id = ? AND workspace_id = ? AND status = ?)",
      ).bind(crypto.randomUUID(), workspaceId, actorId, action, "agent", agentId, agentId, workspaceId, status),
    ]);
    return results[0]?.meta.changes === 1;
  }
}
