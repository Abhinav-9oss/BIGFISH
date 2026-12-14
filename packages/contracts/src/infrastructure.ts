/**
 * Provider-neutral infrastructure contracts.
 *
 * These types describe capabilities and evidence; they do not provision resources.
 * A provider is production-eligible only when every required capability is verified
 * and its billing behavior satisfies the explicit zero-cost policy.
 */

export type InfrastructureCapability =
  | "compute.container_runtime"
  | "compute.restart_and_health_checks"
  | "network.private_network"
  | "network.egress_deny_by_default"
  | "network.metadata_protection"
  | "network.private_control_plane"
  | "secrets.managed_secret_store"
  | "storage.persistent_volume"
  | "storage.object_storage"
  | "database.relational"
  | "observability.logs_and_metrics";

export type CapabilityStatus = "verified" | "supported_unverified" | "unsupported";

export interface CapabilityAssessment {
  status: CapabilityStatus;
  /** Stable evidence identifier, such as a CI artifact or reviewed runbook entry. */
  evidenceRef?: string;
  notes?: string;
}

export type ProviderPricingModel = "free_only" | "free_tier" | "paid" | "unknown";
export type BillingOverrunBehavior = "hard_stop_no_charge" | "can_become_paid" | "unknown";

export interface InfrastructureProviderProfile {
  providerId: string;
  displayName: string;
  pricingModel: ProviderPricingModel;
  billingOverrunBehavior: BillingOverrunBehavior;
  paymentMethodRequired: boolean | "unknown";
  estimatedMonthlyCostUsd: number | null;
  capabilities: Partial<Record<InfrastructureCapability, CapabilityAssessment>>;
}

export interface InfrastructureRequirements {
  /** BIGFISH currently requires a strict $0 operating budget. */
  maxMonthlyCostUsd: 0;
  /** Do not accept a free tier that can silently continue as a paid service. */
  requireHardBillingStop: true;
  /** No card or other payment instrument may be required for this deployment. */
  disallowPaymentMethod: true;
  requiredCapabilities: InfrastructureCapability[];
}

export interface ProviderEvaluation {
  eligible: boolean;
  rejectedReasons: string[];
  unverifiedRequirements: string[];
}

/**
 * Conservative provider gate. Unknown billing/security claims never count as
 * passing. "Supported" without independently reviewed evidence is not "verified".
 */
export function evaluateInfrastructureProvider(
  profile: InfrastructureProviderProfile,
  requirements: InfrastructureRequirements,
): ProviderEvaluation {
  const rejectedReasons: string[] = [];
  const unverifiedRequirements: string[] = [];

  if (profile.pricingModel === "paid") rejectedReasons.push("Provider requires a paid plan");
  if (profile.pricingModel === "unknown") unverifiedRequirements.push("Pricing model is unknown");
  if (profile.pricingModel === "free_tier") {
    if (profile.billingOverrunBehavior === "can_become_paid") {
      rejectedReasons.push("Free tier can overrun into paid usage");
    } else if (profile.billingOverrunBehavior === "unknown") {
      unverifiedRequirements.push("Free-tier billing overrun behavior is unknown");
    }
  }
  if (requirements.requireHardBillingStop && profile.billingOverrunBehavior !== "hard_stop_no_charge") {
    if (profile.billingOverrunBehavior === "can_become_paid") {
      if (!rejectedReasons.includes("Free tier can overrun into paid usage")) {
        rejectedReasons.push("Usage can create charges instead of stopping at the free limit");
      }
    } else if (!unverifiedRequirements.includes("Free-tier billing overrun behavior is unknown")) {
      unverifiedRequirements.push("Hard billing stop is not verified");
    }
  }
  if (profile.paymentMethodRequired === true && requirements.disallowPaymentMethod) {
    rejectedReasons.push("Provider requires a payment method");
  } else if (profile.paymentMethodRequired === "unknown") {
    unverifiedRequirements.push("Payment-method requirement is unknown");
  }
  if (profile.estimatedMonthlyCostUsd === null) {
    unverifiedRequirements.push("Monthly cost is not established as zero");
  } else if (!Number.isFinite(profile.estimatedMonthlyCostUsd) || profile.estimatedMonthlyCostUsd < 0) {
    rejectedReasons.push("Estimated monthly cost must be a finite, non-negative amount");
  } else if (profile.estimatedMonthlyCostUsd > requirements.maxMonthlyCostUsd) {
    rejectedReasons.push("Estimated monthly cost exceeds the $0 budget");
  }

  for (const capability of requirements.requiredCapabilities) {
    const assessment = profile.capabilities[capability];
    if (!assessment || assessment.status === "unsupported") {
      rejectedReasons.push("Required capability is missing or unsupported: " + capability);
    } else if (assessment.status !== "verified" || !assessment.evidenceRef?.trim()) {
      unverifiedRequirements.push("Capability lacks independent verification evidence: " + capability);
    }
  }

  return {
    eligible: rejectedReasons.length === 0 && unverifiedRequirements.length === 0,
    rejectedReasons: [...new Set(rejectedReasons)],
    unverifiedRequirements: [...new Set(unverifiedRequirements)],
  };
}

export type BrowserRuntimeProviderId = "local" | "cdp" | "cloudflare-browser-run";

/**
 * Provider-neutral lifecycle contract. Provider SDKs and credentials stay
 * inside adapters; the runtime only connects and closes browser instances.
 */
export interface BrowserProviderAdapter<TBrowser = unknown> {
  readonly id: BrowserRuntimeProviderId;
  connect(): Promise<TBrowser>;
  close(browser: TBrowser): Promise<void>;
}


export interface VerifiedIdentity {
  subject: string;
  email: string;
  displayName: string | null;
  role: string;
  expiresAt: number;
}

export type IdentityVerificationResult =
  | { verified: true; identity: VerifiedIdentity }
  | { verified: false; reason: string };

/** Provider-neutral access-token verification; provider-specific claims stay in adapters. */
export interface IdentityProvider {
  verifyAccessToken(token: string): Promise<IdentityVerificationResult>;
}

/** Secret names are intentionally finite; callers cannot enumerate runtime bindings. */
export type SecretName =
  | "local_runtime_token"
  | "browser_runtime_token"
  | "worker_agent_token";

/** Read-only secret access. Secret material must never be logged or persisted in source control. */
export interface SecretProvider {
  getSecret(name: SecretName): Promise<string | null>;
}
