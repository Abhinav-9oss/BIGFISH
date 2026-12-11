import type { IntelligenceRequest } from "@bigfish/contracts";
import { AgentExecutionEngine, LocalModelRuntimeAdapter } from "@bigfish/intelligence";
import { D1TaskStore } from "./task-store.js";

interface AgentWorkerEnv {
  DB: D1Database;
  LOCAL_RUNTIME_URL?: string;
  LOCAL_RUNTIME_TOKEN?: string;
  LOCAL_MODEL_ID?: string;
}

interface RuntimeHealth {
  ready?: unknown;
  modelIds?: unknown;
  availableMemoryMb?: unknown;
}

interface RuntimeInput {
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  max_tokens: number;
}

class HttpLocalRuntime {
  private readonly baseUrl: URL;

  constructor(baseUrl: string, private readonly token: string) {
    const parsed = new URL(baseUrl);
    const isLoopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if ((parsed.protocol !== "https:" && !(isLoopback && parsed.protocol === "http:")) || parsed.username || parsed.password) {
      throw new Error("Local runtime URL must use HTTPS and must not contain credentials");
    }
    this.baseUrl = parsed;
  }

  private endpoint(path: string): URL {
    return new URL(path, this.baseUrl);
  }

  async health(): Promise<{ ready: boolean; modelIds: string[]; availableMemoryMb?: number }> {
    const response = await fetch(this.endpoint("/health"), {
      headers: { Authorization: "Bearer " + this.token, Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Local runtime health check failed");
    const health = await response.json() as RuntimeHealth;
    const modelIds = Array.isArray(health.modelIds)
      ? health.modelIds.filter((value): value is string => typeof value === "string" && value.length > 0)
      : [];
    return {
      ready: health.ready === true,
      modelIds,
      ...(typeof health.availableMemoryMb === "number" && Number.isFinite(health.availableMemoryMb)
        ? { availableMemoryMb: health.availableMemoryMb }
        : {}),
    };
  }

  async run(model: string, input: RuntimeInput): Promise<unknown> {
    const response = await fetch(this.endpoint("/v1/chat/completions"), {
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.token,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model,
        messages: input.messages,
        max_tokens: input.max_tokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error("Local runtime inference request failed");
    return response.json();
  }
}

async function recordRuntimeHeartbeat(
  db: D1Database,
  status: string,
  modelId: string | null,
  ready: boolean,
  memoryMb: number | null,
  errorCode: string | null,
): Promise<void> {
  await db.prepare(
    "INSERT INTO agent_runtime_heartbeats (id,status,model_id,model_ready,available_memory_mb,last_checked_at,last_error_code) VALUES ('primary',?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'),?) " +
    "ON CONFLICT(id) DO UPDATE SET status=excluded.status,model_id=excluded.model_id,model_ready=excluded.model_ready,available_memory_mb=excluded.available_memory_mb,last_checked_at=excluded.last_checked_at,last_error_code=excluded.last_error_code",
  ).bind(status, modelId, ready ? 1 : 0, memoryMb, errorCode).run();
}

async function enqueueDueSchedules(db: D1Database): Promise<number> {
  const due = await db.prepare(
    "SELECT s.id,s.workspace_id,s.agent_id,s.title,s.input_json,s.interval_minutes,s.next_run_at " +
    "FROM agent_schedules s JOIN agents a ON a.id=s.agent_id AND a.workspace_id=s.workspace_id " +
    "WHERE s.status='active' AND s.next_run_at <= datetime('now') AND a.status='active' " +
    "AND COALESCE(json_extract(a.configuration_json,'$.allowScheduling'),0)=1 " +
    "ORDER BY s.next_run_at ASC LIMIT 10",
  ).all<{id:string;workspace_id:string;agent_id:string;title:string;input_json:string;interval_minutes:number;next_run_at:string}>();
  let created = 0;
  for (const schedule of due.results ?? []) {
    const taskId = crypto.randomUUID();
    const marker = new Date().toISOString();
    const batch = await db.batch([
      db.prepare(
        "UPDATE agent_schedules SET last_run_at=?,next_run_at=datetime(next_run_at,'+' || interval_minutes || ' minutes'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
        "WHERE id=? AND status='active' AND next_run_at=?",
      ).bind(marker, schedule.id, schedule.next_run_at),
      db.prepare(
        "INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority,schedule_id) " +
        "SELECT ?,?,?,?,?,3,? WHERE EXISTS (SELECT 1 FROM agent_schedules WHERE id=? AND status='active' AND last_run_at=?)",
      ).bind(taskId, schedule.workspace_id, schedule.agent_id, schedule.title, schedule.input_json, schedule.id, schedule.id, marker),
      db.prepare(
        "INSERT INTO task_events (id,workspace_id,task_id,event_type,payload_json) " +
        "SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=?)",
      ).bind(crypto.randomUUID(), schedule.workspace_id, taskId, "task.schedule_triggered", JSON.stringify({scheduleId:schedule.id}), taskId),
    ]);
    if ((batch[1] as {meta:{changes:number}}).meta.changes === 1) created += 1;
  }
  return created;
}

/**
 * Processes a small, bounded number of queued workspaces per scheduled run.
 * It deliberately does nothing until an operator configures a self-hosted
 * local runtime. No hosted or paid model provider is selected as a fallback.
 */
export async function runAgentWorker(env: AgentWorkerEnv): Promise<{
  status: "disabled" | "runtime_unavailable" | "idle" | "processed";
  processed?: number;
  schedulesEnqueued?: number;
}> {
  const schedulesEnqueued = await enqueueDueSchedules(env.DB);
  const runtimeUrl = env.LOCAL_RUNTIME_URL?.trim();
  const runtimeToken = env.LOCAL_RUNTIME_TOKEN?.trim();
  const modelId = env.LOCAL_MODEL_ID?.trim();
  if (!runtimeUrl || !runtimeToken || !modelId) {
    await recordRuntimeHeartbeat(env.DB, "not_configured", modelId || null, false, null, "RUNTIME_CONFIG_MISSING");
    return { status: "disabled", schedulesEnqueued };
  }

  let runtime: HttpLocalRuntime;
  let adapter: LocalModelRuntimeAdapter;
  let health: Awaited<ReturnType<LocalModelRuntimeAdapter["healthCheck"]>>;
  try {
    runtime = new HttpLocalRuntime(runtimeUrl, runtimeToken);
    adapter = new LocalModelRuntimeAdapter(runtime);
    health = await adapter.healthCheck();
  } catch {
    await recordRuntimeHeartbeat(env.DB, "offline", modelId, false, null, "RUNTIME_HEALTH_CHECK_FAILED");
    return { status: "runtime_unavailable", schedulesEnqueued };
  }
  if (!health.ready || !health.modelIds.includes(modelId)) {
    await recordRuntimeHeartbeat(env.DB, "model_unavailable", modelId, false, health.availableMemoryMb ?? null, "MODEL_NOT_READY");
    return { status: "runtime_unavailable", schedulesEnqueued };
  }
  await recordRuntimeHeartbeat(env.DB, "ready", modelId, true, health.availableMemoryMb ?? null, null);

  const workspaces = await env.DB.prepare(
    "SELECT workspace_id FROM tasks WHERE status = 'queued' " +
    "AND (scheduled_at IS NULL OR scheduled_at <= datetime('now')) " +
    "GROUP BY workspace_id ORDER BY MIN(priority) ASC, MIN(created_at) ASC LIMIT 3",
  ).all<{ workspace_id: string }>();

  const workspaceIds = (workspaces.results ?? []).map((row) => row.workspace_id);
  if (workspaceIds.length === 0) return { status: "idle", processed: 0 };

  const tasks = new D1TaskStore(env.DB);
  const agents = {
    async get(workspaceId: string, agentId: string) {
      const row = await env.DB.prepare(
        "SELECT id,workspace_id AS workspaceId,name,description,role,status,configuration_json FROM agents WHERE id = ? AND workspace_id = ? LIMIT 1",
      ).bind(agentId, workspaceId).first<{
        id: string; workspaceId: string; name: string; description: string; role: string;
        status: string; configuration_json: string;
      }>();
      if (!row || (row.status !== "draft" && row.status !== "active" && row.status !== "paused")) return null;
      let config: Record<string, unknown> = {};
      try { config = JSON.parse(row.configuration_json) as Record<string, unknown>; } catch { /* use safe defaults */ }
      return {
        id: row.id, workspaceId: row.workspaceId, name: row.name, description: row.description,
        role: row.role, status: row.status as "draft" | "active" | "paused",
        managerAgentId: typeof config.managerAgentId === "string" ? config.managerAgentId : null,
        allowDelegation: config.allowDelegation === true,
      };
    },
    async listDirectReports(workspaceId: string, managerAgentId: string) {
      const rows = await env.DB.prepare(
        "SELECT id,name FROM agents WHERE workspace_id=? AND status='active' AND json_extract(configuration_json,'$.managerAgentId')=? ORDER BY created_at ASC LIMIT 20",
      ).bind(workspaceId, managerAgentId).all<{id:string;name:string}>();
      return rows.results ?? [];
    },
  };
  const models = {
    async execute(
      workspaceId: string,
      request: IntelligenceRequest,
      _maxInputTokens: number,
      maxOutputTokens: number,
    ) {
      const result = await adapter.invoke(modelId, request.messages, maxOutputTokens);
      await env.DB.prepare(
        "INSERT INTO usage_records (id,workspace_id,provider,model,input_tokens,output_tokens,estimated_cost_usd) VALUES (?,?,?,?,?,?,0)",
      ).bind(
        crypto.randomUUID(),
        workspaceId,
        adapter.providerId,
        modelId,
        result.inputTokens,
        result.outputTokens,
      ).run();
      return {
        content: result.content,
        providerId: adapter.providerId,
        modelId,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        estimatedCostUsd: 0,
        fallbackUsed: false,
      };
    },
  };

  const engine = new AgentExecutionEngine(tasks, agents, models);
  let processed = 0;
  for (const workspaceId of workspaceIds) {
    const outcome = await engine.executeNext(workspaceId, "scheduled-" + crypto.randomUUID());
    if (outcome.status !== "idle") processed += 1;
  }
  return { status: processed > 0 ? "processed" : "idle", processed, schedulesEnqueued };
}
