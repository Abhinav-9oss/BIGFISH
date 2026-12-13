import type {
  CreateUserMemoryInput,
  CreatedUserMemory,
  UserMemoryRecord,
  UserMemoryRepository,
  UserMemorySource,
} from "@bigfish/contracts";

interface MemoryRow {
  id: string;
  memory_type: string;
  content: string;
  metadata_json: string;
  source: string;
  training_consent: number | boolean;
  created_at: string;
  expires_at: string | null;
}

function normalizeSource(source: string): UserMemorySource {
  if (source === "user_created" || source === "user_approved_summary") return source;
  return "system";
}

export class D1MemoryRepository implements UserMemoryRepository {
  constructor(private readonly db: D1Database) {}

  async listForUser(workspaceId: string, userId: string): Promise<UserMemoryRecord[]> {
    const rows = await this.db.prepare(
      "SELECT id,memory_type,content,metadata_json,source,training_consent,created_at,expires_at " +
      "FROM memories WHERE workspace_id = ? AND user_id = ? AND scope = 'user' ORDER BY created_at DESC LIMIT 100",
    ).bind(workspaceId, userId).all<MemoryRow>();

    return (rows.results ?? []).map((row) => ({
      id: row.id,
      workspaceId,
      userId,
      memoryType: row.memory_type,
      content: row.content,
      metadataJson: row.metadata_json,
      source: normalizeSource(row.source),
      trainingConsent: row.training_consent === 1 || row.training_consent === true,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }));
  }

  async createForUser(input: CreateUserMemoryInput): Promise<CreatedUserMemory> {
    if (!input.id || !input.workspaceId || !input.userId ||
        !input.content.trim() || input.content.length > 4000 ||
        !/^[a-z0-9_-]{1,40}$/i.test(input.memoryType) ||
        input.metadataJson.length > 2000) {
      throw new Error("INVALID_MEMORY");
    }
    try {
      JSON.parse(input.metadataJson);
    } catch {
      throw new Error("INVALID_MEMORY_METADATA");
    }
    if (input.expiresAt !== null && !Number.isFinite(Date.parse(input.expiresAt))) {
      throw new Error("INVALID_MEMORY_EXPIRY");
    }

    await this.db.batch([
      this.db.prepare(
        "INSERT INTO memories (id,workspace_id,user_id,scope,memory_type,content,metadata_json,source,training_consent,expires_at) " +
        "VALUES (?,?,?,'user',?,?,?,'user_created',0,?)",
      ).bind(
        input.id, input.workspaceId, input.userId, input.memoryType,
        input.content, input.metadataJson, input.expiresAt,
      ),
      this.db.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)",
      ).bind(
        crypto.randomUUID(), input.workspaceId, input.userId,
        "memory.created", "memory", input.id,
      ),
    ]);

    return {
      id: input.id,
      memoryType: input.memoryType,
      content: input.content,
      metadataJson: input.metadataJson,
      source: "user_created",
      trainingConsent: false,
    };
  }

  async deleteForUser(workspaceId: string, userId: string, memoryId: string): Promise<boolean> {
    const results = await this.db.batch([
      this.db.prepare(
        "DELETE FROM memories WHERE id = ? AND workspace_id = ? AND user_id = ? AND scope = 'user'",
      ).bind(memoryId, workspaceId, userId),
      this.db.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) " +
        "SELECT ?,?,?,?,?,? WHERE changes() = 1",
      ).bind(
        crypto.randomUUID(), workspaceId, userId,
        "memory.deleted", "memory", memoryId,
      ),
    ]);
    return results[0]?.meta.changes === 1;
  }
}
