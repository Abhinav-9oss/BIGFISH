import type { UsageLedger, UsageModelIdentity, UsageBudgetSnapshot } from "@bigfish/contracts";

export class D1UsageLedger implements UsageLedger {
  constructor(private readonly db: D1Database) {}

  async getWorkspaceUsage(workspaceId: string): Promise<{ spendTodayUsd: number }> {
    const row = await this.db.prepare(
      "SELECT COALESCE(SUM(actual_cost_usd),0) AS spend FROM usage_records WHERE workspace_id = ? AND date(created_at) = date('now')",
    ).bind(workspaceId).first<{ spend: number }>();
    return { spendTodayUsd: Number(row?.spend ?? 0) };
  }

  async getBudgetSnapshot(workspaceId: string): Promise<UsageBudgetSnapshot> {
    const [budget, totals] = await Promise.all([
      this.db.prepare(
        "SELECT enabled,daily_limit_usd,per_request_limit_usd FROM usage_budgets WHERE workspace_id = ?",
      ).bind(workspaceId).first<{ enabled: number; daily_limit_usd: number; per_request_limit_usd: number }>(),
      this.db.prepare(
        "SELECT COALESCE((SELECT SUM(actual_cost_usd) FROM usage_records WHERE workspace_id = ? AND date(created_at) = date('now')),0) AS spent, " +
        "COALESCE((SELECT SUM(reserved_usd) FROM usage_reservations WHERE workspace_id = ? AND status = 'reserved' AND date(created_at) = date('now')),0) AS reserved",
      ).bind(workspaceId, workspaceId).first<{ spent: number; reserved: number }>(),
    ]);
    return {
      enabled: budget?.enabled === 1,
      dailyLimitUsd: Number(budget?.daily_limit_usd ?? 0),
      perRequestLimitUsd: Number(budget?.per_request_limit_usd ?? 0),
      spendTodayUsd: Number(totals?.spent ?? 0),
      reservedTodayUsd: Number(totals?.reserved ?? 0),
    };
  }

  async reserve(workspaceId: string, reservationId: string, maximumCostUsd: number): Promise<boolean> {
    if (!workspaceId || !reservationId || !Number.isFinite(maximumCostUsd) || maximumCostUsd < 0) return false;
    await this.db.prepare("UPDATE usage_reservations SET status = 'released', settled_at = ? WHERE workspace_id = ? AND status = 'reserved' AND created_at < datetime('now','-15 minutes')")
      .bind(new Date().toISOString(), workspaceId).run();
    const result = await this.db.prepare(
      "INSERT INTO usage_reservations (id,workspace_id,reserved_usd,status) " +
      "SELECT ?,?,?,'reserved' WHERE EXISTS (" +
      "SELECT 1 FROM usage_budgets b WHERE b.workspace_id = ? AND b.enabled = 1 " +
      "AND ? <= b.per_request_limit_usd " +
      "AND COALESCE((SELECT SUM(actual_cost_usd) FROM usage_records WHERE workspace_id = ? AND date(created_at) = date('now')),0) " +
      "+ COALESCE((SELECT SUM(reserved_usd) FROM usage_reservations WHERE workspace_id = ? AND status = 'reserved' AND date(created_at) = date('now')),0) " +
      "+ ? <= b.daily_limit_usd)",
    ).bind(
      reservationId, workspaceId, maximumCostUsd,
      workspaceId, maximumCostUsd, workspaceId, workspaceId, maximumCostUsd,
    ).run();
    return result.meta.changes === 1;
  }

  async settle(
    workspaceId: string,
    reservationId: string,
    model: UsageModelIdentity,
    inputTokens: number,
    outputTokens: number,
    actualCostUsd: number,
  ): Promise<void> {
    if (!Number.isFinite(actualCostUsd) || actualCostUsd < 0) throw new Error("Invalid actual provider cost");
    if (!workspaceId || !reservationId || !model ||
        typeof model.providerId !== "string" || !model.providerId.trim() || model.providerId.length > 120 ||
        typeof model.modelId !== "string" || !model.modelId.trim() || model.modelId.length > 160) {
      throw new Error("Invalid usage identity");
    }
    if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 ||
        !Number.isSafeInteger(outputTokens) || outputTokens < 0) {
      throw new Error("Invalid token usage");
    }
    const usageId = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.db.batch([
      this.db.prepare(
        "UPDATE usage_reservations SET status = 'settled', actual_cost_usd = ?, settled_at = ? WHERE id = ? AND workspace_id = ? AND status = 'reserved'",
      ).bind(actualCostUsd, now, reservationId, workspaceId),
      this.db.prepare(
        "INSERT OR IGNORE INTO usage_records (id,workspace_id,provider,model,input_tokens,output_tokens,estimated_cost_usd,actual_cost_usd,reservation_id) " +
        "SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM usage_reservations WHERE id = ? AND workspace_id = ? AND status = 'settled')",
      ).bind(
        usageId, workspaceId, model.providerId, model.modelId, inputTokens, outputTokens,
        actualCostUsd, actualCostUsd, reservationId, reservationId, workspaceId,
      ),
      this.db.prepare(
        "UPDATE usage_budgets SET enabled = 0, updated_at = ? WHERE workspace_id = ? AND EXISTS (SELECT 1 FROM usage_reservations WHERE id = ? AND workspace_id = ? AND actual_cost_usd > reserved_usd)",
      ).bind(now, workspaceId, reservationId, workspaceId),
    ]);
  }

  async release(workspaceId: string, reservationId: string): Promise<void> {
    await this.db.prepare(
      "UPDATE usage_reservations SET status = 'released', settled_at = ? WHERE id = ? AND workspace_id = ? AND status = 'reserved'",
    ).bind(new Date().toISOString(), reservationId, workspaceId).run();
  }
}
