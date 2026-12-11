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

/**
 * Processes a small, bounded number of queued workspaces per scheduled run.
 * It deliberately does nothing until an operator configures a self-hosted
 * local runtime. No hosted or paid model provider is selected as a fallback.
 */
export async function runAgentWorker(env: AgentWorkerEnv): Promise<{
  status: "disabled" | "runtime_unavailable" | "idle" | "processed";
  processed?: number;
}> {
  const runtimeUrl = env.LOCAL_RUNTIME_URL?.trim();
  const runtimeToken = env.LOCAL_RUNTIME_TOKEN?.trim();
  const modelId = env.LOCAL_MODEL_ID?.trim();
  if (!runtimeUrl || !runtimeToken || !modelId) return { status: "disabled" };

  const runtime = new HttpLocalRuntime(runtimeUrl, runtimeToken);
  const adapter = new LocalModelRuntimeAdapter(runtime);
  const health = await adapter.healthCheck();
  if (!health.ready || !health.modelIds.includes(modelId)) return { status: "runtime_unavailable" };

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
      return env.DB.prepare(
        "SELECT id,workspace_id AS workspaceId,name,description,role,status FROM agents WHERE id = ? AND workspace_id = ? LIMIT 1",
      ).bind(agentId, workspaceId).first<{
        id: string;
        workspaceId: string;
        name: string;
        description: string;
        role: string;
        status: "draft" | "active" | "paused";
      }>();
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
  return { status: processed > 0 ? "processed" : "idle", processed };
}
