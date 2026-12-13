/**
 * Provider-independent BIGFISH compute runtime contracts.
 *
 * This package deliberately contains no provider SDK, credential handling,
 * deployment side effects, or persistence implementation. Provider-specific
 * integrations are injected by the control plane; durable task state remains
 * owned by BIGFISH storage, never by a worker host.
 */

export type RuntimeProviderKind = "hosted" | "device" | "browser";
export type RuntimeProviderHealth = "ready" | "degraded" | "offline" | "unknown";
export type RuntimeWorkerState = "provisioning" | "starting" | "ready" | "busy" | "stopping" | "stopped" | "failed";
export type RuntimeExecutionMode = "container" | "process" | "browser-worker";

export interface RuntimeProviderCapabilities {
  executionModes: RuntimeExecutionMode[];
  persistentBackgroundExecution: boolean;
  durableLocalDisk: boolean;
  outboundHttps: boolean;
  docker: boolean;
  maxMemoryMb: number;
  maxCpuCores: number;
  maxExecutionSeconds: number;
  regions: string[];
}

export interface RuntimeProviderDescriptor {
  id: string;
  displayName: string;
  kind: RuntimeProviderKind;
  health: RuntimeProviderHealth;
  capabilities: RuntimeProviderCapabilities;
  /** Maximum predictable monthly charge for the selected worker configuration. */
  maximumMonthlyCostUsd: number;
  /** True when a payment method must be attached, even if the plan is advertised as free. */
  requiresPaymentMethod: boolean;
  /** True only when the provider documents a hard spending cap or cannot bill over the stated amount. */
  hardCostCeiling: boolean;
  enabled: boolean;
  priority: number;
}

export interface RuntimeRequirements {
  executionMode: RuntimeExecutionMode;
  persistentBackgroundExecution: boolean;
  docker: boolean;
  outboundHttps: boolean;
  minimumMemoryMb: number;
  minimumCpuCores: number;
  minimumExecutionSeconds: number;
  preferredRegions?: string[];
  freeOnly: boolean;
  paymentMethodAllowed: boolean;
}

export type RuntimeSelection =
  | { status: "selected"; provider: RuntimeProviderDescriptor; reason: string }
  | { status: "unavailable"; code: "NO_COMPATIBLE_PROVIDER" | "COST_POLICY_UNSATISFIED"; message: string };

export function validateRuntimeProvider(provider: RuntimeProviderDescriptor): string[] {
  const errors: string[] = [];
  if (!provider.id.trim()) errors.push("provider id is required");
  if (!provider.displayName.trim()) errors.push("provider display name is required");
  if (!Number.isFinite(provider.maximumMonthlyCostUsd) || provider.maximumMonthlyCostUsd < 0) errors.push("monthly cost must be a non-negative finite number");
  if (!Number.isFinite(provider.capabilities.maxMemoryMb) || provider.capabilities.maxMemoryMb < 0) errors.push("memory capacity must be non-negative");
  if (!Number.isFinite(provider.capabilities.maxCpuCores) || provider.capabilities.maxCpuCores < 0) errors.push("CPU capacity must be non-negative");
  if (!Number.isFinite(provider.capabilities.maxExecutionSeconds) || provider.capabilities.maxExecutionSeconds < 0) errors.push("execution limit must be non-negative");
  if (provider.capabilities.executionModes.length === 0) errors.push("at least one execution mode is required");
  return errors;
}

function satisfies(provider: RuntimeProviderDescriptor, requirements: RuntimeRequirements): boolean {
  const caps = provider.capabilities;
  return provider.enabled &&
    provider.health === "ready" &&
    validateRuntimeProvider(provider).length === 0 &&
    caps.executionModes.includes(requirements.executionMode) &&
    (!requirements.persistentBackgroundExecution || caps.persistentBackgroundExecution) &&
    (!requirements.docker || caps.docker) &&
    (!requirements.outboundHttps || caps.outboundHttps) &&
    caps.maxMemoryMb >= requirements.minimumMemoryMb &&
    caps.maxCpuCores >= requirements.minimumCpuCores &&
    caps.maxExecutionSeconds >= requirements.minimumExecutionSeconds &&
    (!requirements.preferredRegions?.length || requirements.preferredRegions.some((region) => caps.regions.includes(region))) &&
    (!requirements.freeOnly || (provider.maximumMonthlyCostUsd === 0 && !provider.requiresPaymentMethod && provider.hardCostCeiling)) &&
    (requirements.paymentMethodAllowed || !provider.requiresPaymentMethod);
}

/** Deterministic, policy-first selection. Never silently upgrades to a paid tier. */
export function selectRuntimeProvider(
  providers: RuntimeProviderDescriptor[],
  requirements: RuntimeRequirements,
): RuntimeSelection {
  const valid = providers.filter((provider) => validateRuntimeProvider(provider).length === 0);
  const costPolicyCandidates = valid.filter((provider) =>
    provider.enabled &&
    provider.health === "ready" &&
    (!requirements.freeOnly || (provider.maximumMonthlyCostUsd === 0 && !provider.requiresPaymentMethod && provider.hardCostCeiling)) &&
    (requirements.paymentMethodAllowed || !provider.requiresPaymentMethod)
  );
  const eligible = costPolicyCandidates.filter((provider) => satisfies(provider, requirements));
  if (eligible.length === 0) {
    if (costPolicyCandidates.length > 0) {
      return { status: "unavailable", code: "NO_COMPATIBLE_PROVIDER", message: "No available provider satisfies the required execution capabilities and resource limits." };
    }
    return {
      status: "unavailable",
      code: requirements.freeOnly ? "COST_POLICY_UNSATISFIED" : "NO_COMPATIBLE_PROVIDER",
      message: requirements.freeOnly
        ? "No verified provider satisfies the zero-cost policy, including payment-method and hard-spending-cap requirements."
        : "No enabled, healthy provider satisfies the cost and payment policy.",
    };
  }
  eligible.sort((a, b) => a.maximumMonthlyCostUsd - b.maximumMonthlyCostUsd || a.priority - b.priority || a.id.localeCompare(b.id));
  const provider = eligible[0];
  return { status: "selected", provider, reason: "Selected the lowest-cost healthy provider that satisfies every declared capability and cost constraint." };
}

export interface RuntimeWorkerSpec {
  workerId: string;
  providerId: string;
  image: string;
  region?: string;
  cpuCores: number;
  memoryMb: number;
  environment: Record<string, string>;
  /** Names only; secret values must be injected by the provider's secret manager. */
  secretReferences: string[];
  maximumMonthlyCostUsd: number;
}

export interface RuntimeWorkerSnapshot {
  workerId: string;
  providerId: string;
  state: RuntimeWorkerState;
  endpoint?: string;
  healthy: boolean;
  observedAt: string;
  detailCode?: string;
}

export interface RuntimeProviderAdapter {
  readonly providerId: string;
  inspectCapabilities(): Promise<RuntimeProviderCapabilities>;
  provisionWorker(spec: RuntimeWorkerSpec): Promise<RuntimeWorkerSnapshot>;
  inspectWorker(workerId: string): Promise<RuntimeWorkerSnapshot>;
  stopWorker(workerId: string): Promise<void>;
  deleteWorker(workerId: string): Promise<void>;
}

export interface RuntimeCheckpoint {
  taskId: string;
  workspaceId: string;
  version: number;
  completedStepIds: string[];
  state: unknown;
  updatedAt: string;
}

export interface RuntimeCheckpointStore {
  load(workspaceId: string, taskId: string): Promise<RuntimeCheckpoint | null>;
  save(checkpoint: RuntimeCheckpoint, expectedVersion: number | null): Promise<boolean>;
}

export interface RuntimeTaskLease {
  taskId: string;
  workspaceId: string;
  leaseToken: string;
  expiresAt: string;
  input: unknown;
}

export interface RuntimeWorkerControlPlane {
  claim(workerId: string, capabilities: RuntimeProviderCapabilities): Promise<RuntimeTaskLease | null>;
  heartbeat(lease: RuntimeTaskLease): Promise<boolean>;
  complete(lease: RuntimeTaskLease, result: unknown): Promise<boolean>;
  fail(lease: RuntimeTaskLease, errorCode: string, retryable: boolean): Promise<boolean>;
}

export interface RuntimeExecutionContext {
  lease: RuntimeTaskLease;
  checkpoint: RuntimeCheckpoint | null;
  checkpoints: RuntimeCheckpointStore;
  controlPlane: RuntimeWorkerControlPlane;
}

/** Validates worker specifications before any provider adapter can create resources. */
export function validateWorkerSpec(spec: RuntimeWorkerSpec, provider: RuntimeProviderDescriptor): string[] {
  const errors: string[] = [];
  if (spec.providerId !== provider.id) errors.push("worker provider does not match selected provider");
  if (!spec.workerId.trim()) errors.push("worker id is required");
  if (!spec.image.trim()) errors.push("worker image is required");
  if (!Number.isFinite(spec.cpuCores) || spec.cpuCores <= 0 || spec.cpuCores > provider.capabilities.maxCpuCores) errors.push("worker CPU request exceeds provider capacity");
  if (!Number.isFinite(spec.memoryMb) || spec.memoryMb <= 0 || spec.memoryMb > provider.capabilities.maxMemoryMb) errors.push("worker memory request exceeds provider capacity");
  if (spec.region && !provider.capabilities.regions.includes(spec.region)) errors.push("worker region is not supported by provider");
  if (!Number.isFinite(spec.maximumMonthlyCostUsd) || spec.maximumMonthlyCostUsd < 0 || spec.maximumMonthlyCostUsd > provider.maximumMonthlyCostUsd) errors.push("worker cost exceeds the approved provider ceiling");
  if (Object.keys(spec.environment).some((key) => /TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY/i.test(key))) errors.push("secret-like environment keys must use provider secret references");
  if (spec.secretReferences.some((name) => !/^[A-Z][A-Z0-9_]{1,79}$/.test(name))) errors.push("secret references must be environment-variable names");
  return errors;
}


export interface RuntimeProviderRegistry {
  list(): Promise<RuntimeProviderDescriptor[]>;
  adapterFor(providerId: string): RuntimeProviderAdapter | null;
}

/**
 * The broker is inert until provision() is explicitly called. It never picks
 * a paid tier outside the supplied policy and rechecks live provider capacity
 * immediately before asking an adapter to create a worker.
 */
export class RuntimeBroker {
  constructor(
    private readonly registry: RuntimeProviderRegistry,
    private readonly requirements: RuntimeRequirements,
  ) {}

  async select(): Promise<RuntimeSelection> {
    return selectRuntimeProvider(await this.registry.list(), this.requirements);
  }

  async provision(spec: RuntimeWorkerSpec): Promise<RuntimeWorkerSnapshot> {
    const selection = await this.select();
    if (selection.status !== "selected") throw new Error(selection.code + ": " + selection.message);
    const provider = selection.provider;
    if (spec.providerId !== provider.id) throw new Error("Worker provider does not match the provider selected by BIGFISH policy");
    const specErrors = validateWorkerSpec(spec, provider);
    if (specErrors.length) throw new Error("Invalid worker specification: " + specErrors.join("; "));
    const adapter = this.registry.adapterFor(provider.id);
    if (!adapter || adapter.providerId !== provider.id) throw new Error("No matching provider adapter is registered");

    const live = await adapter.inspectCapabilities();
    if (!live.executionModes.includes(this.requirements.executionMode) ||
        (this.requirements.persistentBackgroundExecution && !live.persistentBackgroundExecution) ||
        (this.requirements.docker && !live.docker) ||
        (this.requirements.outboundHttps && !live.outboundHttps) ||
        live.maxMemoryMb < spec.memoryMb ||
        live.maxCpuCores < spec.cpuCores ||
        live.maxExecutionSeconds < this.requirements.minimumExecutionSeconds ||
        (spec.region !== undefined && !live.regions.includes(spec.region))) {
      throw new Error("Live provider capabilities no longer satisfy the approved worker specification");
    }

    const snapshot = await adapter.provisionWorker(spec);
    if (snapshot.providerId !== provider.id || snapshot.workerId !== spec.workerId) {
      throw new Error("Provider returned a worker identity that does not match the requested resource");
    }
    return snapshot;
  }
}
