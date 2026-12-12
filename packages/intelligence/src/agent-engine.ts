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
  delegation_depth: number;
  parent_task_id: string | null;
}

export interface ExecutableAgent {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  role: string;
  status: "draft" | "active" | "paused";
  managerAgentId: string | null;
  allowDelegation: boolean;
}

export interface AgentRepository {
  get(workspaceId: string, agentId: string): Promise<ExecutableAgent | null>;
  listDirectReports(workspaceId: string, managerAgentId: string): Promise<Array<{id:string;name:string}>>;
}

export interface TaskExecutionStore {
  claimNext(workspaceId: string, workerId: string, leaseSeconds?: number, maxConcurrentTasks?: number): Promise<ExecutableTask | null>;
  complete(task: ExecutableTask, result: unknown): Promise<boolean>;
  fail(task: ExecutableTask, errorCode: string): Promise<"retry_scheduled" | "failed" | "lease_lost">;
  createDelegated(parent: ExecutableTask, agentId: string, title: string, instructions: string, delegationKey: string): Promise<string | null>;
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
  | { status: "completed"; taskId: string; providerId: string; modelId: string; delegatedTaskIds: string[] }
  | { status: "retry_scheduled" | "failed" | "lease_lost"; taskId: string; code: string };

export class AgentExecutionEngine {
  constructor(
    private readonly tasks: TaskExecutionStore,
    private readonly agents: AgentRepository,
    private readonly models: AgentModelExecutor,
  ) {}

  async executeNext(
    workspaceId: string,
    workerId: string,
    limits: { maxInputChars?: number; maxInputTokens?: number; maxOutputTokens?: number; maxConcurrentTasks?: number } = {},
  ): Promise<AgentExecutionOutcome> {
    const maxInputChars = Math.max(1000, Math.min(8000, Math.floor(limits.maxInputChars ?? 8000)));
    const maxInputTokens = Math.max(1000, Math.min(6000, Math.floor(limits.maxInputTokens ?? 6000)));
    const maxOutputTokens = Math.max(128, Math.min(1200, Math.floor(limits.maxOutputTokens ?? 1200)));
    const maxConcurrentTasks = Math.max(1, Math.min(4, Math.floor(limits.maxConcurrentTasks ?? 1)));
    const task = await this.tasks.claimNext(workspaceId, workerId, 90, maxConcurrentTasks);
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
    if (instructions.length > maxInputChars) return this.fail(task, "TASK_INPUT_TOO_LARGE");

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
          ...(agent.allowDelegation && task.delegation_depth < 3 ? [
            "You may delegate bounded subtasks only to the direct reports listed below.",
            "When delegation is genuinely useful, respond as JSON with keys content (a concise status string) and delegations (an array of at most 3 objects with agentId, title, instructions).",
            "Do not invent agent IDs. Do not include secrets or request external side effects.",
            "Direct reports: " + JSON.stringify(await this.agents.listDirectReports(workspaceId, agent.id)),
            "If delegation is not needed, respond normally without a delegations field.",
          ] : ["Delegation is disabled for this agent or the maximum delegation depth has been reached."]),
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
      }, maxInputTokens, maxOutputTokens);
      let content = result.content;
      let delegationRequests: Array<{agentId?:unknown;title?:unknown;instructions?:unknown}> = [];
      try {
        const envelope = JSON.parse(result.content) as {content?:unknown;delegations?:unknown};
        if (envelope && typeof envelope === "object" && Array.isArray(envelope.delegations)) {
          if (typeof envelope.content === "string") content = envelope.content.slice(0, 12000);
          delegationRequests = envelope.delegations.slice(0, 3) as typeof delegationRequests;
        }
      } catch {
        // Plain-text responses remain valid; delegation requires the explicit JSON envelope.
      }
      const delegatedTaskIds: string[] = [];
      if (agent.allowDelegation && task.delegation_depth < 3 && delegationRequests.length > 0) {
        const reports = await this.agents.listDirectReports(workspaceId, agent.id);
        const allowed = new Set(reports.map((report) => report.id));
        for (let index = 0; index < delegationRequests.length; index += 1) {
          const item = delegationRequests[index];
          if (typeof item.agentId !== "string" || !allowed.has(item.agentId) ||
              typeof item.title !== "string" || typeof item.instructions !== "string") continue;
          const title = item.title.trim().slice(0, 160);
          const instructions = item.instructions.trim().slice(0, 8000);
          if (!title || !instructions) continue;
          const childId = await this.tasks.createDelegated(
            task, item.agentId, title, instructions, item.agentId + ":" + title.toLowerCase(),
          );
          if (childId) delegatedTaskIds.push(childId);
        }
      }
      const saved = await this.tasks.complete(task, {
        content,
        delegatedTaskIds,
        providerId: result.providerId,
        modelId: result.modelId,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        costUsd: result.estimatedCostUsd,
        fallbackUsed: result.fallbackUsed,
      });
      if (!saved) return { status: "lease_lost", taskId: task.id, code: "TASK_LEASE_LOST" };
      return { status: "completed", taskId: task.id, providerId: result.providerId, modelId: result.modelId, delegatedTaskIds };
    } catch {
      return this.fail(task, "AGENT_EXECUTION_FAILED");
    }
  }

  private async fail(task: ExecutableTask, code: string): Promise<AgentExecutionOutcome> {
    const status = await this.tasks.fail(task, code);
    return { status, taskId: task.id, code };
  }
}
