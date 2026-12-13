export interface WorkspaceMetrics {
  workspaces: number;
  projects: number;
  agents: number;
  tasks: number;
  memories: number;
}

function safeCount(value: unknown): number {
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

/**
 * Return aggregate counts only for the authenticated workspace. User memories
 * are further restricted to the requesting user because they are private by
 * default. Every value is bound as a D1 parameter.
 */
export async function getWorkspaceMetrics(
  db: D1Database,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceMetrics> {
  const [workspaces, projects, agents, tasks, memories] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS total FROM workspaces WHERE id = ?")
      .bind(workspaceId).first<{ total: number }>(),
    db.prepare("SELECT COUNT(*) AS total FROM projects WHERE workspace_id = ?")
      .bind(workspaceId).first<{ total: number }>(),
    db.prepare("SELECT COUNT(*) AS total FROM agents WHERE workspace_id = ?")
      .bind(workspaceId).first<{ total: number }>(),
    db.prepare("SELECT COUNT(*) AS total FROM tasks WHERE workspace_id = ?")
      .bind(workspaceId).first<{ total: number }>(),
    db.prepare("SELECT COUNT(*) AS total FROM memories WHERE workspace_id = ? AND user_id = ?")
      .bind(workspaceId, userId).first<{ total: number }>(),
  ]);

  return {
    workspaces: safeCount(workspaces?.total),
    projects: safeCount(projects?.total),
    agents: safeCount(agents?.total),
    tasks: safeCount(tasks?.total),
    memories: safeCount(memories?.total),
  };
}
