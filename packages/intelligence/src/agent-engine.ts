import type { IntelligenceMessage, IntelligenceRequest } from "@bigfish/contracts";

export interface ExecutableTask {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  title: string;
  input_json: string;
  attempt_count: number;
  max_attempts: number;
  worker_id: string;
}

export interface ExecutableAgent {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  role: string;
  status: "draft" | "active" | "paused";
}

export interface AgentRepository {
  get(workspaceId: string, agentId: string): Promise<ExecutableAgent | null>;
}

export interface TaskExecutionStore {
  claimNext(workspaceId: string, workerId: string, leaseSeconds?: number): Promise<ExecutableTask | null>;
  complete(task: ExecutableTask, result: unknown): Promise<boolean>;
  fail(task: ExecutableTask, errorCode: string): Promise<"retry_scheduled" | "failed" | "lease_lost">;
}

export interface AgentModelExecutor {
  execute(workspaceId: string, request: IntelligenceRequest, maxInputTokens: number, maxOutputTokens: number): Promise<{
    content: string;
    providerId: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    fallbackUsed: boolean;
  }>;
}

export type AgentExecutionOutcome =
  | { status: "idle" }
  | { status: "completed"; taskId: string; providerId: string; modelId: string }
  | { status: "retry_scheduled" | "failed" | "lease_lost"; taskId: string; code: string };

export class AgentExecutionEngine {
  constructor(
    private readonly tasks: TaskExecutionStore,
    private readonly agents: AgentRepository,
    private readonly models: AgentModelExecutor,
  ) {}

  async executeNext(workspaceId: string, workerId: string): Promise<AgentExecutionOutcome> {
    const task = await this.tasks.claimNext(workspaceId, workerId);
    if (!task) return { status: "idle" };

    if (!task.agent_id) return this.fail(task, "AGENT_REQUIRED");
    const agent = await this.agents.get(workspaceId, task.agent_id);
    if (!agent) return this.fail(task, "AGENT_NOT_FOUND");
    if (agent.status !== "active") return this.fail(task, "AGENT_NOT_ACTIVE");

    let input: Record<string, unknown>;
    try {
      const parsed = JSON.parse(task.input_json) as unknown;
      input = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return this.fail(task, "TASK_INPUT_INVALID");
    }
    const instructions = typeof input.instructions === "string" ? input.instructions : JSON.stringify(input);
    if (instructions.length > 8000) return this.fail(task, "TASK_INPUT_TOO_LARGE");

    const messages: IntelligenceMessage[] = [
      {
        role: "system",
        content: [
          "You are a BIGFISH workspace agent.",
          "Role: " + agent.role,
          "Name: " + agent.name,
          "Purpose: " + agent.description,
          "Complete the assigned task using only the capabilities actually available.",
          "Do not claim to have used tools, accessed files, or performed external actions unless those actions were actually provided and executed.",
          "If information is missing, state the limitation clearly.",
        ].join("\n"),
      },
      {
        role: "user",
        content: "Task: " + task.title + "\n\nInstructions:\n" + instructions,
      },
    ];

    try {
      const result = await this.models.execute(workspaceId, {
        messages,
        taskType: "agent",
        preferredMode: "automatic",
      }, 6000, 1200);
      const saved = await this.tasks.complete(task, {
        content: result.content,
        providerId: result.providerId,
        modelId: result.modelId,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        costUsd: result.estimatedCostUsd,
        fallbackUsed: result.fallbackUsed,
      });
      if (!saved) return { status: "lease_lost", taskId: task.id, code: "TASK_LEASE_LOST" };
      return { status: "completed", taskId: task.id, providerId: result.providerId, modelId: result.modelId };
    } catch {
      return this.fail(task, "AGENT_EXECUTION_FAILED");
    }
  }

  private async fail(task: ExecutableTask, code: string): Promise<AgentExecutionOutcome> {
    const status = await this.tasks.fail(task, code);
    return { status, taskId: task.id, code };
  }
}
