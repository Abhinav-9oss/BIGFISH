export type ComputeProviderScope = "shared_free" | "user_account" | "browser_local" | "device_node";
export type ComputeProviderState = "ready" | "quota_exhausted" | "unavailable" | "unconfigured";
export type ComputeCapability = "linux" | "javascript" | "persistent_storage" | "background_processes" | "gpu";
export interface ComputeProviderCandidate {
  id: string;
  scope: ComputeProviderScope;
  state: ComputeProviderState;
  capabilities: ComputeCapability[];
  priority: number;
  accountConnected: boolean;
  userAuthorized: boolean;
  paidExecutionAllowed: boolean;
  estimatedCostMicros: number;
  quotaRemaining: number | null;
}
export interface ComputeRequest {
  requiredCapabilities: ComputeCapability[];
  allowPaidExecution: boolean;
  maxCostMicros: number;
}
export type ComputeRouteDecision =
  | { status: "selected"; provider: ComputeProviderCandidate; fallbackProviderIds: string[]; reason: string }
  | { status: "browser_fallback"; reason: string }
  | { status: "queued"; reason: string };

const SCOPE_RANK: Record<ComputeProviderScope, number> = {
  shared_free: 0,
  user_account: 1,
  device_node: 2,
  browser_local: 3,
};

export function selectComputeProvider(
  request: ComputeRequest,
  providers: ComputeProviderCandidate[],
): ComputeRouteDecision {
  const eligible = providers.filter((provider) => {
    if (provider.state !== "ready" || provider.scope === "browser_local") return false;
    if (!provider.capabilities.includes("javascript") && !provider.capabilities.includes("linux")) return false;
    if (!request.requiredCapabilities.every((capability) => provider.capabilities.includes(capability))) return false;
    if (provider.quotaRemaining !== null && provider.quotaRemaining <= 0) return false;
    if (!Number.isSafeInteger(provider.estimatedCostMicros) || provider.estimatedCostMicros < 0) return false;
    if (!Number.isSafeInteger(request.maxCostMicros) || request.maxCostMicros < 0) return false;
    if (provider.estimatedCostMicros > request.maxCostMicros) return false;
    if (provider.scope === "user_account" && (!provider.accountConnected || !provider.userAuthorized)) return false;
    if (provider.scope === "device_node" && !provider.userAuthorized) return false;
    if (provider.estimatedCostMicros > 0 && (!request.allowPaidExecution || !provider.paidExecutionAllowed)) return false;
    return true;
  }).sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] || a.priority - b.priority);

  if (eligible.length > 0) {
    const selected = eligible[0];
    return {
      status: "selected",
      provider: selected,
      fallbackProviderIds: eligible.slice(1).map((provider) => provider.id),
      reason: selected.scope === "user_account"
        ? "Shared compute was unavailable; using an explicitly connected and authorized personal provider."
        : selected.scope === "shared_free"
          ? "Using an available shared provider within its free quota."
          : "Using an authorized compatible compute source.",
    };
  }

  const browser = providers.find((provider) =>
    provider.scope === "browser_local" &&
    provider.state === "ready" &&
    request.requiredCapabilities.every((capability) => provider.capabilities.includes(capability))
  );
  if (browser) return { status: "browser_fallback", reason: "No eligible remote provider is available; run only tasks supported by the browser runtime." };
  return { status: "queued", reason: "No authorized provider satisfies the requested capabilities and spending policy. Keep the task queued; do not create resources or incur charges." };
}
