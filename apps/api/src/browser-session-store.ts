import type {
  BrowserSessionRecord,
  BrowserSessionRepository,
  ReserveBrowserSessionInput,
} from "@bigfish/contracts";

interface BrowserSessionRow {
  id: string;
  runtime_session_id: string;
  expires_at: string;
  hard_expires_at: string;
}

export class D1BrowserSessionRepository implements BrowserSessionRepository {
  constructor(private readonly db: D1Database) {}

  async pruneExpired(): Promise<number> {
    const result = await this.db.prepare(
      "DELETE FROM browser_sessions WHERE expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "OR hard_expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
    ).run();
    return Number(result.meta.changes ?? 0);
  }

  async reserveForUser(input: ReserveBrowserSessionInput): Promise<boolean> {
    if (!input.id || !input.workspaceId || !input.userId ||
        !input.provisionalRuntimeSessionId.startsWith("pending:") ||
        !Number.isInteger(input.maxActiveSessions) || input.maxActiveSessions < 1 ||
        input.maxActiveSessions > 2 ||
        !Number.isFinite(Date.parse(input.expiresAt)) ||
        !Number.isFinite(Date.parse(input.hardExpiresAt)) ||
        Date.parse(input.expiresAt) > Date.parse(input.hardExpiresAt)) {
      throw new Error("INVALID_BROWSER_SESSION_RESERVATION");
    }
    const result = await this.db.prepare(
      "INSERT INTO browser_sessions (id,workspace_id,user_id,runtime_session_id,expires_at,hard_expires_at) " +
      "SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM browser_sessions " +
      "WHERE workspace_id=? AND user_id=? AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "AND hard_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')) < ?",
    ).bind(
      input.id, input.workspaceId, input.userId, input.provisionalRuntimeSessionId,
      input.expiresAt, input.hardExpiresAt, input.workspaceId, input.userId,
      input.maxActiveSessions,
    ).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async setRuntimeSession(
    workspaceId: string,
    userId: string,
    sessionId: string,
    runtimeSessionId: string,
    expiresAt: string,
    hardExpiresAt: string,
  ): Promise<boolean> {
    if (!runtimeSessionId || runtimeSessionId.startsWith("pending:") ||
        !Number.isFinite(Date.parse(expiresAt)) ||
        !Number.isFinite(Date.parse(hardExpiresAt)) || Date.parse(expiresAt) > Date.parse(hardExpiresAt)) {
      throw new Error("INVALID_BROWSER_RUNTIME_SESSION");
    }
    const result = await this.db.prepare(
      "UPDATE browser_sessions SET runtime_session_id=?,expires_at=?,hard_expires_at=? " +
      "WHERE id=? AND workspace_id=? AND user_id=? AND runtime_session_id LIKE 'pending:%'",
    ).bind(runtimeSessionId, expiresAt, hardExpiresAt, sessionId, workspaceId, userId).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async getForUser(
    workspaceId: string,
    userId: string,
    sessionId: string,
  ): Promise<BrowserSessionRecord | null> {
    const row = await this.db.prepare(
      "SELECT id,runtime_session_id,expires_at,hard_expires_at FROM browser_sessions " +
      "WHERE id=? AND workspace_id=? AND user_id=? LIMIT 1",
    ).bind(sessionId, workspaceId, userId).first<BrowserSessionRow>();
    if (!row) return null;
    return {
      id: row.id,
      runtimeSessionId: row.runtime_session_id,
      expiresAt: row.expires_at,
      hardExpiresAt: row.hard_expires_at,
    };
  }

  async deleteForUser(workspaceId: string, userId: string, sessionId: string): Promise<boolean> {
    const result = await this.db.prepare(
      "DELETE FROM browser_sessions WHERE id=? AND workspace_id=? AND user_id=?",
    ).bind(sessionId, workspaceId, userId).run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async touchForUser(
    workspaceId: string,
    userId: string,
    sessionId: string,
    idleExpiresAt: string,
  ): Promise<boolean> {
    if (!Number.isFinite(Date.parse(idleExpiresAt))) throw new Error("INVALID_BROWSER_SESSION_EXPIRY");
    const result = await this.db.prepare(
      "UPDATE browser_sessions SET last_used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')," +
      "expires_at=MIN(?,hard_expires_at) WHERE id=? AND workspace_id=? AND user_id=?",
    ).bind(idleExpiresAt, sessionId, workspaceId, userId).run();
    return Number(result.meta.changes ?? 0) === 1;
  }
}
