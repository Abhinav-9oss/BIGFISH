import type { PlatformStatusMetrics, PlatformStatusRepository } from "@bigfish/contracts";

const COUNTABLE_TABLES = ["workspaces", "projects", "agents", "tasks", "memories"] as const;
type CountableTable = typeof COUNTABLE_TABLES[number];

export class D1PlatformStatusRepository implements PlatformStatusRepository {
  constructor(private readonly db: D1Database) {}

  async checkConnection(): Promise<void> {
    await this.db.prepare("SELECT 1 AS ok").first<{ ok: number }>();
  }

  async getMetrics(): Promise<PlatformStatusMetrics> {
    const tables = await this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ).all<{ name: string }>();
    const tableNames = new Set((tables.results ?? []).map((row) => row.name));
    const count = async (table: CountableTable): Promise<number> => {
      if (!tableNames.has(table)) return 0;
      const row = await this.db.prepare("SELECT COUNT(*) AS total FROM " + table).first<{ total: number }>();
      return Math.max(0, Number(row?.total ?? 0) || 0);
    };
    const [workspaces, projects, agents, tasks, memories] = await Promise.all(
      COUNTABLE_TABLES.map((table) => count(table)),
    );
    return {
      workspaces, projects, agents, tasks, memories,
      tableCount: tableNames.size,
    };
  }
}
