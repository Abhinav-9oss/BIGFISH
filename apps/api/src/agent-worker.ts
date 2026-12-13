import { hasNodeCapacity, selectComputeNode, type ComputeNode, type IntelligenceRequest } from "@bigfish/contracts";
import { AgentExecutionEngine, LocalModelRuntimeAdapter } from "@bigfish/intelligence";
import { D1TaskStore } from "./task-store.js";

interface AgentWorkerEnv {
  DB: D1Database;
  WORKER_AGENT_WORKSPACE_ID?: string;
  LOCAL_RUNTIME_URL?: string;
  LOCAL_RUNTIME_TOKEN?: string;
  LOCAL_MODEL_ID?: string;
  LOCAL_RUNTIME_KIND?: string;
  LOCAL_RUNTIME_MAX_CONCURRENCY?: string;
  LOCAL_RUNTIME_MAX_DAILY_TASKS?: string;
  COMPUTE_MAX_DAILY_TASKS?: string;
  LOCAL_RUNTIME_MAX_INPUT_CHARS?: string;
  LOCAL_RUNTIME_MAX_OUTPUT_TOKENS?: string;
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

interface OllamaTagsResponse { models?: Array<{ name?: string; model?: string }> }
interface OllamaChatResponse {
  message?: { content?: string };
  prompt_eval_count?: number;
  eval_count?: number;
  done_reason?: string;
}

/** Direct Ollama API adapter. The configured URL must be reachable over HTTPS
 * (or loopback for local development); it is never exposed to browser clients. */
class HttpOllamaRuntime {
  private readonly baseUrl: URL;

  constructor(baseUrl: string, private readonly token: string) {
    const parsed = new URL(baseUrl);
    const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if ((parsed.protocol !== "https:" && !(loopback && parsed.protocol === "http:")) || parsed.username || parsed.password) {
      throw new Error("Ollama URL must use HTTPS and must not contain embedded credentials");
    }
    this.baseUrl = parsed;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.token ? { Authorization: "Bearer " + this.token } : {}), ...extra };
  }

  async health(): Promise<{ ready: boolean; modelIds: string[]; availableMemoryMb?: number }> {
    const response = await fetch(new URL("/api/tags", this.baseUrl), {
      headers: this.headers({ Accept: "application/json" }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Ollama tags endpoint unavailable");
    const result = await response.json() as OllamaTagsResponse;
    const modelIds = (result.models ?? []).flatMap((model) => {
      const id = typeof model.name === "string" ? model.name : model.model;
      return typeof id === "string" && id.length > 0 ? [id] : [];
    });
    return { ready: modelIds.length > 0, modelIds };
  }

  async run(model: string, input: RuntimeInput): Promise<unknown> {
    const response = await fetch(new URL("/api/chat", this.baseUrl), {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json", Accept: "application/json" }),
      body: JSON.stringify({
        model,
        messages: input.messages,
        stream: false,
        options: { num_predict: Math.max(1, Math.min(1200, input.max_tokens)) },
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new Error("Ollama inference request failed with status " + response.status);
    const result = await response.json() as OllamaChatResponse;
    if (typeof result.message?.content !== "string" || !result.message.content.trim()) {
      throw new Error("Ollama returned an empty response");
    }
    return {
      response: result.message.content,
      usage: {
        input_tokens: result.prompt_eval_count,
        output_tokens: result.eval_count,
      },
      stop_reason: result.done_reason,
    };
  }
}

async function nativeNodeId(runtimeUrl: string, workspaceId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(runtimeUrl + ":" + workspaceId));
  const suffix = Array.from(new Uint8Array(digest).slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return "ollama-" + suffix;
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

export async function enqueueDueSchedules(db: D1Database, workspaceId: string): Promise<number> {
  const due = await db.prepare(
    "SELECT s.id,s.workspace_id,s.agent_id,s.title,s.input_json,s.interval_minutes,s.next_run_at " +
    "FROM agent_schedules s JOIN agents a ON a.id=s.agent_id AND a.workspace_id=s.workspace_id " +
    "WHERE s.status='active' AND s.next_run_at <= datetime('now') AND a.status='active' " +
    "AND s.workspace_id=? " +
    "AND COALESCE(json_extract(a.configuration_json,'$.allowScheduling'),0)=1 " +
    "ORDER BY s.next_run_at ASC LIMIT 10",
  ).bind(workspaceId).all<{id:string;workspace_id:string;agent_id:string;title:string;input_json:string;interval_minutes:number;next_run_at:string}>();
  let created = 0;
  for (const schedule of due.results ?? []) {
    const taskId = crypto.randomUUID();
    const marker = new Date().toISOString();
    const batch = await db.batch([
      db.prepare(
        "UPDATE agent_schedules SET last_run_at=?,next_run_at=datetime('now','+' || interval_minutes || ' minutes'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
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
  // A single configured local runtime must be explicitly assigned to one
  // workspace. Never infer ownership from queued tasks or impersonate every
  // workspace owner with the same operator-controlled runtime.
  const workspaceId = env.WORKER_AGENT_WORKSPACE_ID?.trim();
  if (!workspaceId || workspaceId.length > 80) {
    await recordRuntimeHeartbeat(env.DB, "not_configured", env.LOCAL_MODEL_ID?.trim() || null, false, null, "WORKER_WORKSPACE_SCOPE_MISSING");
    return { status: "disabled", schedulesEnqueued: 0 };
  }
  const schedulesEnqueued = await enqueueDueSchedules(env.DB, workspaceId);
  const runtimeUrl = env.LOCAL_RUNTIME_URL?.trim();
  const runtimeToken = env.LOCAL_RUNTIME_TOKEN?.trim() ?? "";
  const modelId = env.LOCAL_MODEL_ID?.trim();
  const runtimeKind = env.LOCAL_RUNTIME_KIND === "ollama" ? "ollama" : "openai-compatible";
  if (!runtimeUrl || !modelId || (runtimeKind !== "ollama" && !runtimeToken)) {
    await recordRuntimeHeartbeat(env.DB, "not_configured", modelId || null, false, null, "RUNTIME_CONFIG_MISSING");
    return { status: "disabled", schedulesEnqueued };
  }

  let runtime: HttpLocalRuntime | HttpOllamaRuntime;
  let adapter: LocalModelRuntimeAdapter;
  let health: Awaited<ReturnType<LocalModelRuntimeAdapter["healthCheck"]>>;
  try {
    runtime = runtimeKind === "ollama"
      ? new HttpOllamaRuntime(runtimeUrl, runtimeToken)
      : new HttpLocalRuntime(runtimeUrl, runtimeToken);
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

  const configuredConcurrency = Number(env.LOCAL_RUNTIME_MAX_CONCURRENCY ?? "1");
  const nodeConcurrency = Number.isFinite(configuredConcurrency)
    ? Math.max(1, Math.min(4, Math.floor(configuredConcurrency)))
    : 1;
  const owner = await env.DB.prepare(
    "SELECT user_id FROM workspace_members WHERE workspace_id=? AND role='owner' ORDER BY user_id ASC LIMIT 1",
  ).bind(workspaceId).first<{ user_id: string }>();
  if (!owner) {
    await recordRuntimeHeartbeat(env.DB, "not_configured", modelId, false, null, "WORKER_WORKSPACE_OWNER_MISSING");
    return { status: "disabled", schedulesEnqueued };
  }

  // Refresh the configured native node on every successful cron tick, even
  // when its workspace has no queued tasks. This keeps idle capacity visible.
  const nodeId = await nativeNodeId(runtimeUrl, workspaceId);
  const capabilities = {
    taskClasses: ["private_local", "public_batch"],
    modelIds: health.modelIds,
    webgpu: false,
    wasm: true,
    memoryMb: health.availableMemoryMb ?? 0,
    concurrency: nodeConcurrency,
  };
  await env.DB.prepare(
    "INSERT INTO compute_nodes (id,workspace_id,owner_id,node_type,status,capabilities_json,volunteer_consent,sandbox_verified,last_seen_at,updated_at) " +
    "VALUES (?,?,?,'native','online',?,0,0,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
    "ON CONFLICT(id) DO UPDATE SET status='online',capabilities_json=excluded.capabilities_json,last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at " +
    "WHERE compute_nodes.workspace_id=excluded.workspace_id AND compute_nodes.owner_id=excluded.owner_id AND compute_nodes.status NOT IN ('revoked','paused')",
  ).bind(nodeId, workspaceId, owner.user_id, JSON.stringify(capabilities)).run();

  const workspaces = await env.DB.prepare(
    "SELECT workspace_id FROM tasks WHERE workspace_id=? AND status = 'queued' " +
    "AND (scheduled_at IS NULL OR scheduled_at <= datetime('now')) " +
    "GROUP BY workspace_id ORDER BY MIN(priority) ASC, MIN(created_at) ASC LIMIT 1",
  ).bind(workspaceId).all<{ workspace_id: string }>();

  const workspaceIds = (workspaces.results ?? []).map((row) => row.workspace_id);
  if (workspaceIds.length === 0) return { status: "idle", processed: 0 };
  const configuredDailyLimit = Number(env.COMPUTE_MAX_DAILY_TASKS ?? env.LOCAL_RUNTIME_MAX_DAILY_TASKS ?? "50");
  const dailyTaskLimit = Number.isFinite(configuredDailyLimit)
    ? Math.max(1, Math.min(500, Math.floor(configuredDailyLimit)))
    : 50;
  const configuredInputLimit = Number(env.LOCAL_RUNTIME_MAX_INPUT_CHARS ?? "8000");
  const maxInputChars = Number.isFinite(configuredInputLimit)
    ? Math.max(1000, Math.min(8000, Math.floor(configuredInputLimit)))
    : 8000;
  const configuredOutputLimit = Number(env.LOCAL_RUNTIME_MAX_OUTPUT_TOKENS ?? "1200");
  const maxOutputTokens = Number.isFinite(configuredOutputLimit)
    ? Math.max(128, Math.min(1200, Math.floor(configuredOutputLimit)))
    : 1200;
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
    const nodeRows = await env.DB.prepare(
      "SELECT id,owner_id,node_type,status,capabilities_json,volunteer_consent,sandbox_verified,last_seen_at " +
      "FROM compute_nodes WHERE workspace_id=? AND status='online' AND last_seen_at>datetime('now','-10 minutes') LIMIT 50",
    ).bind(workspaceId).all<{
      id:string;owner_id:string;node_type:string;status:string;capabilities_json:string;
      volunteer_consent:number;sandbox_verified:number;last_seen_at:string;
    }>();
    const nodes: ComputeNode[] = (nodeRows.results ?? []).flatMap((row) => {
      try {
        const raw = JSON.parse(row.capabilities_json) as Record<string, unknown>;
        const taskClasses = Array.isArray(raw.taskClasses)
          ? raw.taskClasses.filter((value): value is "private_local" | "volunteer_safe" | "public_batch" =>
              value === "private_local" || value === "volunteer_safe" || value === "public_batch")
          : [];
        const modelIds = Array.isArray(raw.modelIds) ? raw.modelIds.filter((value): value is string => typeof value === "string") : [];
        if (row.node_type !== "browser" && row.node_type !== "native" && row.node_type !== "volunteer") return [];
        return [{
          id: row.id, ownerId: row.owner_id, workspaceId, type: row.node_type,
          state: "online" as const, lastSeenAt: row.last_seen_at,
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
      ownerId: owner.user_id,
      modelId,
    });
    if (!selected || selected.id !== nodeId || selected.type !== "native") continue;
    const active = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM tasks WHERE workspace_id=? AND status='running' AND worker_id LIKE ? AND locked_until>datetime('now')",
    ).bind(workspaceId, "native:" + nodeId + ":%").first<{ total: number }>();
    if (!hasNodeCapacity(selected, Number(active?.total ?? 0))) continue;
    const usageDate = new Date().toISOString().slice(0, 10);
    const reservation = await env.DB.prepare(
      "INSERT INTO compute_usage_daily (workspace_id,usage_date,tasks_started) VALUES (?,?,1) " +
      "ON CONFLICT(workspace_id,usage_date) DO UPDATE SET tasks_started=tasks_started+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
      "WHERE tasks_started < ?",
    ).bind(workspaceId, usageDate, dailyTaskLimit).run();
    if (reservation.meta.changes !== 1) continue;
    const outcome = await engine.executeNext(
      workspaceId,
      "native:" + nodeId,
      { maxInputChars, maxInputTokens: 6000, maxOutputTokens, maxConcurrentTasks: nodeConcurrency },
    );
    if (outcome.status === "idle") {
      await env.DB.prepare(
        "UPDATE compute_usage_daily SET tasks_started=MAX(0,tasks_started-1),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE workspace_id=? AND usage_date=?",
      ).bind(workspaceId, usageDate).run();
    } else {
      processed += 1;
    }
  }
  return { status: processed > 0 ? "processed" : "idle", processed, schedulesEnqueued };
}
