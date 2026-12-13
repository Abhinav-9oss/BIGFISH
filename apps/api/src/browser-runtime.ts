import { hasNodeCapacity, selectComputeNode, type ComputeNode } from "@bigfish/contracts";
import { D1TaskStore, type ClaimedTask } from "./task-store.js";

export interface BrowserAgentContext {
  id: string;
  name: string;
  description: string;
  role: string;
  allowDelegation: boolean;
  directReports: Array<{ id: string; name: string }>;
}

export interface BrowserTaskClaim {
  task: {
    id: string;
    title: string;
    input: unknown;
    attempt: number;
    maxAttempts: number;
    delegationDepth: number;
  };
  leaseToken: string;
  leaseSeconds: number;
  agent: BrowserAgentContext;
}

interface TaskRow extends ClaimedTask {
  locked_until: string | null;
}

function parseObject(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

export async function claimBrowserTask(
  db: D1Database,
  workspaceId: string,
  userId: string,
  nodeId: string,
): Promise<BrowserTaskClaim | null> {
  const rows = await db.prepare(
    "SELECT id,owner_id,node_type,status,capabilities_json,volunteer_consent,sandbox_verified,last_seen_at FROM compute_nodes WHERE workspace_id=? AND status='online' AND last_seen_at>datetime('now','-120 seconds') LIMIT 50",
  ).bind(workspaceId).all<{
    id:string;owner_id:string;node_type:string;status:string;capabilities_json:string;
    volunteer_consent:number;sandbox_verified:number;last_seen_at:string;
  }>();
  const nodes: ComputeNode[] = (rows.results ?? []).flatMap((row) => {
    try {
      const raw = JSON.parse(row.capabilities_json) as Record<string, unknown>;
      const taskClasses = Array.isArray(raw.taskClasses)
        ? raw.taskClasses.filter((value): value is "private_local" | "volunteer_safe" | "public_batch" =>
            value === "private_local" || value === "volunteer_safe" || value === "public_batch")
        : [];
      const modelIds = Array.isArray(raw.modelIds) ? raw.modelIds.filter((value): value is string => typeof value === "string") : [];
      const type = row.node_type === "browser" || row.node_type === "native" || row.node_type === "volunteer" ? row.node_type : null;
      if (!type) return [];
      return [{
        id: row.id, ownerId: row.owner_id, workspaceId, type, state: "online",
        lastSeenAt: row.last_seen_at,
        capabilities: {
          taskClasses, modelIds, webgpu: raw.webgpu === true, wasm: raw.wasm === true,
          memoryMb: typeof raw.memoryMb === "number" ? raw.memoryMb : 0,
          concurrency: typeof raw.concurrency === "number" ? raw.concurrency : 1,
          ...(typeof raw.sandboxVersion === "string" ? { sandboxVersion: raw.sandboxVersion } : {}),
        },
        volunteerConsent: row.volunteer_consent === 1,
        sandboxVerified: row.sandbox_verified === 1,
      }];
    } catch { return []; }
  });
  const selected = selectComputeNode(nodes, {
    taskClass: "private_local",
    ownerId: userId,
    modelId: "onnx-community/Qwen3-0.6B-ONNX",
  });
  if (!selected || selected.id !== nodeId || selected.type !== "browser") return null;
  const active = await db.prepare(
    "SELECT COUNT(*) AS total FROM tasks WHERE workspace_id=? AND status='running' AND worker_id LIKE ? AND locked_until>datetime('now')",
  ).bind(workspaceId,"browser:" + nodeId.slice(0,48) + ":%").first<{total:number}>();
  if (!hasNodeCapacity(selected, Number(active?.total ?? 0))) return null;
  const store = new D1TaskStore(db);
  // A unique worker identity per enrolled node prevents tabs from sharing a lease.
  const task = await store.claimNext(workspaceId, "browser:" + nodeId.slice(0, 48), 300, selected.capabilities.concurrency);
  if (!task) return null;
  if (!task.agent_id) {
    await store.fail(task, "AGENT_REQUIRED");
    return null;
  }

  const agent = await db.prepare(
    "SELECT id,name,description,role,status,configuration_json FROM agents WHERE id=? AND workspace_id=? AND status='active' LIMIT 1",
  ).bind(task.agent_id, workspaceId).first<{
    id: string; name: string; description: string; role: string; status: string; configuration_json: string;
  }>();
  if (!agent) {
    await store.fail(task, "AGENT_NOT_ACTIVE");
    return null;
  }

  const config = parseObject(agent.configuration_json);
  const allowDelegation = config.allowDelegation === true && task.delegation_depth < 3;
  const reports = allowDelegation
    ? await db.prepare(
        "SELECT id,name FROM agents WHERE workspace_id=? AND status='active' AND json_extract(configuration_json,'$.managerAgentId')=? ORDER BY created_at ASC LIMIT 20",
      ).bind(workspaceId, agent.id).all<{id:string;name:string}>()
    : { results: [] as Array<{id:string;name:string}> };

  let input: unknown = {};
  try { input = JSON.parse(task.input_json) as unknown; } catch { /* malformed input is handled by the browser prompt */ }

  return {
    task: {
      id: task.id,
      title: task.title,
      input,
      attempt: task.attempt_count,
      maxAttempts: task.max_attempts,
      delegationDepth: task.delegation_depth,
    },
    leaseToken: task.worker_id,
    leaseSeconds: 300,
    agent: {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      role: agent.role,
      allowDelegation,
      directReports: reports.results ?? [],
    },
  };
}

async function getLeasedTask(
  db: D1Database,
  workspaceId: string,
  taskId: string,
  leaseToken: string,
): Promise<TaskRow | null> {
  return db.prepare(
    "SELECT id,workspace_id,agent_id,title,input_json,attempt_count,max_attempts,worker_id,delegation_depth,parent_task_id,locked_until " +
    "FROM tasks WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND locked_until>datetime('now') LIMIT 1",
  ).bind(taskId, workspaceId, leaseToken).first<TaskRow>();
}

export async function extendBrowserTaskLease(
  db: D1Database,
  workspaceId: string,
  taskId: string,
  leaseToken: string,
): Promise<boolean> {
  const result = await db.prepare(
    "UPDATE tasks SET locked_until=datetime('now','+300 seconds'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
    "WHERE id=? AND workspace_id=? AND status='running' AND worker_id=? AND locked_until>datetime('now')",
  ).bind(taskId, workspaceId, leaseToken).run();
  return result.meta.changes === 1;
}

export async function completeBrowserTask(
  db: D1Database,
  workspaceId: string,
  taskId: string,
  leaseToken: string,
  content: string,
  delegations: Array<{agentId: string; title: string; instructions: string}>,
  modelId: string,
): Promise<{ completed: boolean; delegatedTaskIds: string[] }> {
  if (!content.trim() || content.length > 12000) throw new Error("INVALID_TASK_RESULT");
  const task = await getLeasedTask(db, workspaceId, taskId, leaseToken);
  if (!task || !task.agent_id) return { completed: false, delegatedTaskIds: [] };

  const agentRow = await db.prepare(
    "SELECT configuration_json FROM agents WHERE id=? AND workspace_id=? AND status='active' LIMIT 1",
  ).bind(task.agent_id, workspaceId).first<{configuration_json:string}>();
  const config = agentRow ? parseObject(agentRow.configuration_json) : {};
  const canDelegate = config.allowDelegation === true && task.delegation_depth < 3;
  const reports = canDelegate
    ? await db.prepare(
        "SELECT id FROM agents WHERE workspace_id=? AND status='active' AND json_extract(configuration_json,'$.managerAgentId')=?",
      ).bind(workspaceId, task.agent_id).all<{id:string}>()
    : { results: [] as Array<{id:string}> };
  const allowed = new Set((reports.results ?? []).map((row) => row.id));
  const store = new D1TaskStore(db);
  const delegatedTaskIds: string[] = [];

  if (canDelegate) {
    for (const [index, item] of delegations.slice(0, 3).entries()) {
      if (!allowed.has(item.agentId) || !item.title.trim() || !item.instructions.trim()) continue;
      const childId = await store.createDelegated(
        task,
        item.agentId,
        item.title.trim().slice(0, 160),
        item.instructions.trim().slice(0, 8000),
        item.agentId + ":" + item.title.trim().toLowerCase().slice(0, 120) + ":" + index,
      );
      if (childId) delegatedTaskIds.push(childId);
    }
  }

  const completed = await store.complete(task, {
    content,
    delegatedTaskIds,
    providerId: "bigfish-browser-local",
    modelId,
    fallbackUsed: false,
  });
  return { completed, delegatedTaskIds };
}

export async function failBrowserTask(
  db: D1Database,
  workspaceId: string,
  taskId: string,
  leaseToken: string,
  errorCode: string,
): Promise<"retry_scheduled" | "failed" | "lease_lost"> {
  const task = await getLeasedTask(db, workspaceId, taskId, leaseToken);
  if (!task) return "lease_lost";
  return new D1TaskStore(db).fail(task, errorCode);
}
