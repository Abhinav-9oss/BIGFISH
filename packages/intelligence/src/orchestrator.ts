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

  async execute(workspaceId: string, request: IntelligenceRequest, maxInputTokens: number, maxOutputTokens: number): Promise<OrchestrationResult> {
    if (!Number.isInteger(maxInputTokens) || maxInputTokens < 1 || !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1) {
      throw new Error("Invalid request token budget");
    }
    const [models, usage] = await Promise.all([
      this.registry.list(),
      this.ledger.getWorkspaceUsage(workspaceId),
    ]);
    const decision = selectModelRoute(request, models, this.policy, {
      spendTodayUsd: usage.spendTodayUsd,
      maxInputTokens,
      maxOutputTokens,
    });
    if (decision.status !== "selected") throw new Error(decision.code + ": " + decision.message);

    const candidates = [decision.model, ...decision.fallbackModelIds
      .map((id) => models.find((model) => model.id === id))
      .filter((model): model is ModelDescriptor => Boolean(model))];
    let lastError: unknown = new Error("No compatible model adapter is configured");

    for (let index = 0; index < candidates.length; index += 1) {
      const model = candidates[index];
      const adapter = this.adapters.get(model.providerId);
      if (!adapter) continue;
      const maximumCost = estimateCostUsd(model, maxInputTokens, maxOutputTokens);
      if (maximumCost === null || maximumCost > this.policy.maxCostPerRequestUsd) continue;

      const reservationId = crypto.randomUUID();
      const reserved = await this.ledger.reserve(workspaceId, reservationId, maximumCost);
      if (!reserved) {
        lastError = new Error("Workspace budget reservation was rejected");
        continue;
      }

      let response: Awaited<ReturnType<ModelAdapter["invoke"]>>;
      try {
        response = await adapter.invoke(model.modelId, request.messages, maxOutputTokens);
      } catch (error) {
        await this.ledger.release(workspaceId, reservationId);
        lastError = error;
        continue;
      }

      const actualCost = estimateCostUsd(model, response.inputTokens, response.outputTokens);
      if (actualCost === null) {
        await this.ledger.release(workspaceId, reservationId);
        lastError = new Error("Provider usage was missing verified pricing metadata");
        continue;
      }

      // Settle even if a provider exceeded the supplied token ceiling: the real
      // provider charge must never be hidden. The D1 ledger disables the budget
      // automatically when actual usage exceeds the reservation.
      await this.ledger.settle(workspaceId, reservationId, model, response.inputTokens, response.outputTokens, actualCost);
      if (response.inputTokens > maxInputTokens || response.outputTokens > maxOutputTokens) {
        throw new Error("Provider exceeded the enforced token ceiling; actual usage was recorded and the workspace budget was disabled.");
      }

      return {
        ...response,
        providerId: model.providerId,
        modelId: model.modelId,
        estimatedCostUsd: actualCost,
        fallbackUsed: decision.fallbackUsed || index > 0,
      };
    }
    throw lastError instanceof Error ? lastError : new Error("All eligible model adapters failed");
  }
}
