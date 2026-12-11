import type { IntelligenceRequest } from "@bigfish/contracts";
import { estimateCostUsd, selectModelRoute } from "./index.js";
import type { ModelAdapter, ModelDescriptor, ProviderRegistry, RoutingPolicy, UsageLedger } from "./index.js";

export interface OrchestrationResult {
  content: string;
  providerId: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  fallbackUsed: boolean;
}

export class IntelligenceOrchestrator {
  constructor(
    private readonly registry: ProviderRegistry,
    private readonly adapters: Map<string, ModelAdapter>,
    private readonly ledger: UsageLedger,
    private readonly policy: RoutingPolicy,
  ) {}

  async execute(workspaceId: string, request: IntelligenceRequest, estimatedInputTokens: number, maxOutputTokens: number): Promise<OrchestrationResult> {
    const [models, usage] = await Promise.all([
      this.registry.list(),
      this.ledger.getWorkspaceUsage(workspaceId),
    ]);
    const decision = selectModelRoute(request, models, this.policy, {
      spendTodayUsd: usage.spendTodayUsd,
      estimatedInputTokens,
      maxOutputTokens,
    });
    if (decision.status !== "selected") throw new Error(decision.code + ": " + decision.message);

    const candidates = [decision.model, ...decision.fallbackModelIds.map((id) => models.find((model) => model.id === id)).filter((model): model is ModelDescriptor => Boolean(model))];
    let lastError: unknown = new Error("No compatible model adapter is configured");

    for (let index = 0; index < candidates.length; index += 1) {
      const model = candidates[index];
      const adapter = this.adapters.get(model.providerId);
      if (!adapter) continue;
      const estimatedCost = estimateCostUsd(model, estimatedInputTokens, maxOutputTokens);
      if (estimatedCost === null || estimatedCost > this.policy.maxCostPerRequestUsd || usage.spendTodayUsd + estimatedCost > this.policy.maxDailySpendUsd) continue;
      try {
        const response = await adapter.invoke(model.modelId, request.messages, maxOutputTokens);
        const actualCost = estimateCostUsd(model, response.inputTokens, response.outputTokens);
        if (actualCost === null || usage.spendTodayUsd + actualCost > this.policy.maxDailySpendUsd) {
          throw new Error("Actual usage exceeded the remaining workspace budget; response was not recorded as billable usage.");
        }
        await this.ledger.record(workspaceId, model, response.inputTokens, response.outputTokens, actualCost);
        return {
          ...response,
          providerId: model.providerId,
          modelId: model.modelId,
          estimatedCostUsd: actualCost,
          fallbackUsed: index > 0,
        };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("All eligible model adapters failed");
  }
}
