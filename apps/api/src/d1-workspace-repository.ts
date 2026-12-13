import type {
  EnsurePersonalWorkspaceInput,
  EnsurePersonalWorkspaceResult,
  WorkspaceMembershipRecord,
  WorkspaceRepository,
} from "@bigfish/contracts";

/**
 * Cloudflare D1 implementation of the workspace repository port.
 * SQL, D1 statements, and database-specific row shapes stay inside this file.
 */
export class D1WorkspaceRepository implements WorkspaceRepository {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async ensurePersonalWorkspace(
    input: EnsurePersonalWorkspaceInput,
  ): Promise<EnsurePersonalWorkspaceResult> {
    const userId = input.userId;
    const email = input.email.toLowerCase();
    const displayName = input.displayName;
    const workspaceId = "personal_" + userId;

    await this.db.batch([
      this.db.prepare(
        "INSERT INTO users (id,email,display_name) VALUES (?,?,?) " +
        "ON CONFLICT(id) DO UPDATE SET email=excluded.email, " +
        "display_name=COALESCE(excluded.display_name,users.display_name)",
      ).bind(userId, email, displayName),
      this.db.prepare(
        "INSERT OR IGNORE INTO workspaces (id,name) VALUES (?,?)",
      ).bind(workspaceId, displayName ? displayName + "'s workspace" : "Personal workspace"),
      this.db.prepare(
        "INSERT OR IGNORE INTO workspace_members (workspace_id,user_id,role) VALUES (?,?, 'owner')",
      ).bind(workspaceId, userId),
      this.db.prepare(
        "INSERT OR IGNORE INTO usage_budgets (workspace_id,enabled,daily_limit_usd,per_request_limit_usd) VALUES (?,0,0,0)",
      ).bind(workspaceId),
    ]);

    const [user, workspace] = await Promise.all([
      this.db.prepare(
        "SELECT id,email,display_name FROM users WHERE id = ?",
      ).bind(userId).first<{ id: string; email: string; display_name: string | null }>(),
      this.db.prepare(
        "SELECT id,name FROM workspaces WHERE id = ?",
      ).bind(workspaceId).first<{ id: string; name: string }>(),
    ]);

    if (!user || !workspace) {
      throw new Error("WORKSPACE_INITIALIZATION_INCOMPLETE");
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        displayName: user.display_name,
      },
      workspace: {
        id: workspace.id,
        name: workspace.name,
      },
    };
  }

  async findPersonalMembership(userId: string): Promise<WorkspaceMembershipRecord | null> {
    const workspaceId = "personal_" + userId;
    const row = await this.db.prepare(
      "SELECT wm.workspace_id,wm.role,u.id,u.email,u.display_name " +
      "FROM workspace_members wm JOIN users u ON u.id=wm.user_id " +
      "WHERE wm.user_id=? AND wm.workspace_id=? LIMIT 1",
    ).bind(userId, workspaceId).first<{
      workspace_id: string;
      role: string;
      id: string;
      email: string;
      display_name: string | null;
    }>();

    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      userId: row.id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
    };
  }
}
