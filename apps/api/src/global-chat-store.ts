import type {
  CreateGlobalChatMessageResult,
  GlobalChatMessageRecord,
  GlobalChatRepository,
  ListGlobalChatInput,
  ReportGlobalChatMessageResult,
} from "@bigfish/contracts";

interface ChatMessageRow {
  id: string;
  user_id: string;
  display_name: string;
  body: string;
  created_at: string;
}

interface ChatCounts {
  recent_count: number;
  daily_count: number;
}

export class D1GlobalChatRepository implements GlobalChatRepository {
  constructor(private readonly db: D1Database) {}

  async listMessages(input: ListGlobalChatInput): Promise<GlobalChatMessageRecord[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50 ||
        input.afterId.length > 80 ||
        (input.after !== null && (input.after.length > 40 || !Number.isFinite(Date.parse(input.after))))) {
      throw new Error("INVALID_GLOBAL_CHAT_CURSOR");
    }
    const rows = input.after
      ? await this.db.prepare(
          "SELECT id,user_id,display_name,body,created_at FROM global_chat_messages " +
          "WHERE created_at > ? OR (created_at = ? AND id > ?) ORDER BY created_at ASC,id ASC LIMIT ?",
        ).bind(input.after, input.after, input.afterId, input.limit).all<ChatMessageRow>()
      : await this.db.prepare(
          "SELECT id,user_id,display_name,body,created_at FROM global_chat_messages " +
          "ORDER BY created_at DESC,id DESC LIMIT ?",
        ).bind(input.limit).all<ChatMessageRow>();
    const result = (rows.results ?? []).map((row) => this.toRecord(row));
    return input.after ? result : result.reverse();
  }

  async createMessage(input: {
    id: string;
    userId: string;
    displayName: string;
    body: string;
  }): Promise<CreateGlobalChatMessageResult> {
    if (!input.id || !input.userId || !input.displayName.trim() || input.displayName.length > 60 ||
        !input.body.trim() || input.body.length > 1000 ||
        /\bBearer\s+[A-Za-z0-9._~+/-]{8,}|(["']?(?:password|passwd|secret|token|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^"'\s,;}]+/i.test(input.body)) {
      throw new Error("INVALID_GLOBAL_CHAT_MESSAGE");
    }

    // Rate limits are checked in the INSERT predicate itself so concurrent requests
    // cannot both pass a separate COUNT query and exceed the per-user limits.
    const inserted = await this.db.prepare(
      "INSERT INTO global_chat_messages (id,user_id,display_name,body) " +
      "SELECT ?,?,?,? WHERE " +
      "(SELECT COUNT(*) FROM global_chat_messages WHERE user_id=? AND datetime(created_at)>=datetime('now','-1 minute')) < 8 " +
      "AND (SELECT COUNT(*) FROM global_chat_messages WHERE user_id=? AND date(created_at)=date('now')) < 100",
    ).bind(input.id, input.userId, input.displayName, input.body, input.userId, input.userId).run();

    if (Number(inserted.meta.changes ?? 0) !== 1) {
      const counts = await this.db.prepare(
        "SELECT " +
        "(SELECT COUNT(*) FROM global_chat_messages WHERE user_id=? AND datetime(created_at)>=datetime('now','-1 minute')) AS recent_count, " +
        "(SELECT COUNT(*) FROM global_chat_messages WHERE user_id=? AND date(created_at)=date('now')) AS daily_count",
      ).bind(input.userId, input.userId).first<ChatCounts>();
      if (Number(counts?.recent_count ?? 0) >= 8) return { status: "rate_limited" };
      if (Number(counts?.daily_count ?? 0) >= 100) return { status: "daily_limit" };
      throw new Error("GLOBAL_CHAT_INSERT_NOT_COMMITTED");
    }

    const row = await this.db.prepare(
      "SELECT id,user_id,display_name,body,created_at FROM global_chat_messages WHERE id=? AND user_id=? LIMIT 1",
    ).bind(input.id, input.userId).first<ChatMessageRow>();
    if (!row) throw new Error("GLOBAL_CHAT_MESSAGE_READBACK_FAILED");
    return { status: "created", message: this.toRecord(row) };
  }

  async reportMessage(
    messageId: string,
    reporterId: string,
    reason: "spam" | "harassment" | "unsafe" | "other",
  ): Promise<ReportGlobalChatMessageResult> {
    if (!messageId || messageId.length > 80 || !reporterId ||
        !["spam", "harassment", "unsafe", "other"].includes(reason)) {
      throw new Error("INVALID_GLOBAL_CHAT_REPORT");
    }
    const inserted = await this.db.prepare(
      "INSERT OR IGNORE INTO global_chat_reports (id,message_id,reporter_id,reason) " +
      "SELECT ?,?,?,? WHERE EXISTS (" +
      "SELECT 1 FROM global_chat_messages WHERE id=? AND user_id<>?)",
    ).bind(crypto.randomUUID(), messageId, reporterId, reason, messageId, reporterId).run();
    if (Number(inserted.meta.changes ?? 0) === 1) return "created";

    const message = await this.db.prepare(
      "SELECT user_id FROM global_chat_messages WHERE id=? LIMIT 1",
    ).bind(messageId).first<{ user_id: string }>();
    if (!message) return "not_found";
    if (message.user_id === reporterId) return "own_message";
    return "already_reported";
  }

  private toRecord(row: ChatMessageRow): GlobalChatMessageRecord {
    return {
      id: row.id,
      userId: row.user_id,
      displayName: row.display_name,
      body: row.body,
      createdAt: row.created_at,
    };
  }
}
