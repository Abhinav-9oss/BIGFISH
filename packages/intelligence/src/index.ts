import type { IntelligenceMessage, IntelligenceRequest, ProviderCapabilities } from "@bigfish/contracts";

export type ProviderKind = "local" | "managed" | "external";
export type ProviderHealth = "ready" | "degraded" | "offline";

export interface ModelDescriptor {
  id: string;
  providerId: string;
  modelId: string;
  kind: ProviderKind;
  enabled: boolean;
  health: ProviderHealth;
  managedCredentialReady: boolean;
  userApiKeyRequired: false;
  capabilities: ProviderCapabilities;
  inputUsdPerMillionTokens?: number;
  outputUsdPerMillionTokens?: number;
  priority: number;
}

export interface RoutingPolicy {
  mode: "automatic" | "external" | "local";
  allowedProviderIds?: string[];
  blockedProviderIds?: string[];
  allowManagedProviders: boolean;
  allowExternalFallback: boolean;
  maxCostPerRequestUsd: number;
  maxDailySpendUsd: number;
}

export interface UsageSnapshot {
  spendTodayUsd: number;
  maxInputTokens: number;
  maxOutputTokens: number;
}

export type RouteDecision =
  | { status: "selected"; model: ModelDescriptor; estimatedCostUsd: number; fallbackModelIds: string[]; fallbackUsed: boolean; reason: string }
  | { status: "unavailable"; code: "NO_ELIGIBLE_MODEL" | "COST_UNKNOWN" | "REQUEST_BUDGET_EXCEEDED" | "DAILY_BUDGET_EXCEEDED"; message: string };

export function estimateCostUsd(model: ModelDescriptor, inputTokens: number, outputTokens: number): number | null {
  const inputRate = model.inputUsdPerMillionTokens;
  const outputRate = model.outputUsdPerMillionTokens;
  if (inputRate === undefined || outputRate === undefined ||
      !Number.isFinite(inputRate) || !Number.isFinite(outputRate) ||
      inputRate < 0 || outputRate < 0) return null;
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens) ||
      inputTokens < 0 || outputTokens < 0) return null;
  return (inputTokens * inputRate + outputTokens * outputRate) / 1_000_000;
}

function supportsTask(model: ModelDescriptor, request: IntelligenceRequest): boolean {
  if (request.taskType === "coding") return model.capabilities.tools;
  if (request.taskType === "analysis") return model.capabilities.tools || model.capabilities.streaming;
  return true;
}

function modeAllows(model: ModelDescriptor, mode: RoutingPolicy["mode"]): boolean {
  if (mode === "local") return model.kind === "local";
  if (mode === "external") return model.kind !== "local";
  return true;
}

export function selectModelRoute(
  request: IntelligenceRequest,
  models: ModelDescriptor[],
  policy: RoutingPolicy,
  usage: UsageSnapshot,
): RouteDecision {
  // Invalid budget data must fail closed; never treat NaN or negative values as unlimited.
  if (!Number.isFinite(policy.maxCostPerRequestUsd) || policy.maxCostPerRequestUsd < 0) {
    return { status: "unavailable", code: "REQUEST_BUDGET_EXCEEDED", message: "The workspace per-request spending limit is invalid." };
  }
  if (!Number.isFinite(policy.maxDailySpendUsd) || policy.maxDailySpendUsd < 0 ||
      !Number.isFinite(usage.spendTodayUsd) || usage.spendTodayUsd < 0) {
    return { status: "unavailable", code: "DAILY_BUDGET_EXCEEDED", message: "The workspace daily spending data or limit is invalid." };
  }

  const allowed = policy.allowedProviderIds ? new Set(policy.allowedProviderIds) : null;
  const blocked = new Set(policy.blockedProviderIds ?? []);
  const eligible = models.filter((model) =>
    model.enabled &&
    model.health === "ready" &&
    model.userApiKeyRequired === false &&
    !blocked.has(model.providerId) &&
    (!allowed || allowed.has(model.providerId)) &&
    modeAllows(model, policy.mode) &&
    (model.kind === "local" || policy.allowManagedProviders) &&
    (model.kind !== "external" || policy.allowExternalFallback) &&
    (model.kind === "local" || model.managedCredentialReady) &&
    supportsTask(model, request)
  );

  const ranked = eligible.sort((a, b) => {
    const rank = (kind: ProviderKind) => policy.mode === "automatic"
      ? ({ local: 0, managed: 1, external: 2 }[kind])
      : policy.mode === "local" ? 0 : ({ managed: 0, external: 1, local: 2 }[kind]);
    return rank(a.kind) - rank(b.kind) || a.priority - b.priority;
  });

  if (ranked.length === 0) {
    return { status: "unavailable", code: "NO_ELIGIBLE_MODEL", message: "No model currently satisfies the workspace routing and security policy." };
  }

  // Filter the entire ranked list before selecting a primary. A missing or
  // over-budget price on the preferred model must not hide a safe fallback.
  // Local models with explicitly configured zero prices remain usable even
  // when the workspace's daily paid-inference budget is zero or exhausted.
  const budgetEligible: Array<{ model: ModelDescriptor; estimatedCostUsd: number }> = [];
  let sawUnknownCost = false;
  let sawRequestBudgetExceeded = false;
  let sawDailyBudgetExceeded = false;

  for (const model of ranked) {
    const estimatedCostUsd = estimateCostUsd(model, usage.maxInputTokens, usage.maxOutputTokens);
    if (estimatedCostUsd === null) {
      sawUnknownCost = true;
      continue;
    }
    if (estimatedCostUsd > policy.maxCostPerRequestUsd) {
      sawRequestBudgetExceeded = true;
      continue;
    }
    if (usage.spendTodayUsd + estimatedCostUsd > policy.maxDailySpendUsd) {
      sawDailyBudgetExceeded = true;
      continue;
    }
    budgetEligible.push({ model, estimatedCostUsd });
  }

  if (budgetEligible.length === 0) {
    if (sawDailyBudgetExceeded) {
      return { status: "unavailable", code: "DAILY_BUDGET_EXCEEDED", message: "The estimated request would exceed the workspace daily AI spending limit." };
    }
    if (sawRequestBudgetExceeded) {
      return { status: "unavailable", code: "REQUEST_BUDGET_EXCEEDED", message: "The estimated request cost exceeds the workspace per-request limit." };
    }
    if (sawUnknownCost) {
      return { status: "unavailable", code: "COST_UNKNOWN", message: "No eligible model has verified price metadata; BIGFISH will not route an unbounded request." };
    }
    return { status: "unavailable", code: "NO_ELIGIBLE_MODEL", message: "No model currently satisfies the workspace routing and security policy." };
  }

  const first = budgetEligible[0];
  return {
    status: "selected",
    model: first.model,
    estimatedCostUsd: first.estimatedCostUsd,
    fallbackModelIds: budgetEligible.slice(1).map(({ model }) => model.id),
    fallbackUsed: first.model.id !== ranked[0].id,
    reason: first.model.id !== ranked[0].id
      ? "A preferred model was skipped because its price or budget was not acceptable."
      : first.model.kind === "local" ? "Prefer local inference when available." : "Use a platform-managed provider route; the end user does not supply provider credentials.",
  };
}

export interface ModelAdapter {
  readonly providerId: string;
  invoke(modelId: string, messages: IntelligenceMessage[], maxOutputTokens: number): Promise<{
    content: string;
    inputTokens: number;
    outputTokens: number;
    finishReason?: string;
  }>;
}

export interface ToolGrant {
  toolId: string;
  allowed: boolean;
  requiresApproval: boolean;
}

export interface AgentExecutionContext {
  workspaceId: string;
  userId: string;
  agentId: string;
  taskId: string;
  toolGrants: ToolGrant[];
}

export interface AgentTool {
  id: string;
  execute(input: unknown, context: AgentExecutionContext): Promise<unknown>;
}

export function canExecuteTool(toolId: string, grants: ToolGrant[]): boolean {
  return grants.some((grant) => grant.toolId === toolId && grant.allowed && !grant.requiresApproval);
}

export interface MemoryRecord {
  id: string;
  workspaceId: string;
  userId?: string;
  scope: "user" | "workspace" | "project" | "agent";
  content: string;
  source: "user_created" | "user_approved_summary" | "system";
  createdAt: string;
  trainingConsent: boolean;
}

export function mayUseForTraining(record: MemoryRecord, explicitConsent: boolean): boolean {
  return explicitConsent && record.trainingConsent === true && record.source === "user_approved_summary";
}

export interface ProviderRegistry {
  list(): Promise<ModelDescriptor[]>;
}
export interface UsageLedger {
  getWorkspaceUsage(workspaceId: string): Promise<{ spendTodayUsd: number }>;
  reserve(workspaceId: string, reservationId: string, maximumCostUsd: number): Promise<boolean>;
  settle(workspaceId: string, reservationId: string, model: ModelDescriptor, inputTokens: number, outputTokens: number, actualCostUsd: number): Promise<void>;
  release(workspaceId: string, reservationId: string): Promise<void>;
}

export * from "./adapters.js";
export * from "./orchestrator.js";
export interface MemoryRepository {
  search(workspaceId: string, userId: string, query: string, limit: number): Promise<MemoryRecord[]>;
  save(record: MemoryRecord): Promise<void>;
  delete(workspaceId: string, userId: string, memoryId: string): Promise<boolean>;
}

export * from "./agent-engine.js";
