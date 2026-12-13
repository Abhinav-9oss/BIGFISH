import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateInfrastructureProvider } from "../dist/infrastructure.js";

const requirements = {
  maxMonthlyCostUsd: 0,
  requireHardBillingStop: true,
  disallowPaymentMethod: true,
  requiredCapabilities: [
    "compute.container_runtime",
    "network.egress_deny_by_default",
    "network.metadata_protection",
  ],
};

function validProfile(overrides = {}) {
  return {
    providerId: "free-provider",
    displayName: "Free Provider",
    pricingModel: "free_only",
    billingOverrunBehavior: "hard_stop_no_charge",
    paymentMethodRequired: false,
    estimatedMonthlyCostUsd: 0,
    capabilities: {
      "compute.container_runtime": { status: "verified", evidenceRef: "ci:container-runtime" },
      "network.egress_deny_by_default": { status: "verified", evidenceRef: "audit:egress-policy" },
      "network.metadata_protection": { status: "verified", evidenceRef: "audit:metadata-policy" },
    },
    ...overrides,
  };
}

test("accepts only a verified zero-cost provider with a hard billing stop", () => {
  const result = evaluateInfrastructureProvider(validProfile(), requirements);
  assert.equal(result.eligible, true);
  assert.deepEqual(result.rejectedReasons, []);
  assert.deepEqual(result.unverifiedRequirements, []);
});

test("rejects a paid plan even when its estimate is zero", () => {
  const result = evaluateInfrastructureProvider(validProfile({ pricingModel: "paid" }), requirements);
  assert.equal(result.eligible, false);
  assert.ok(result.rejectedReasons.some((reason) => reason.includes("paid plan")));
});

test("rejects a free tier that can overrun into paid usage", () => {
  const result = evaluateInfrastructureProvider(validProfile({
    pricingModel: "free_tier",
    billingOverrunBehavior: "can_become_paid",
  }), requirements);
  assert.equal(result.eligible, false);
  assert.ok(result.rejectedReasons.some((reason) => reason.includes("overrun")));
});

test("does not treat unknown billing or payment requirements as a pass", () => {
  const result = evaluateInfrastructureProvider(validProfile({
    pricingModel: "unknown",
    billingOverrunBehavior: "unknown",
    paymentMethodRequired: "unknown",
    estimatedMonthlyCostUsd: null,
  }), requirements);
  assert.equal(result.eligible, false);
  assert.ok(result.unverifiedRequirements.length >= 3);
});

test("rejects unsupported security capabilities", () => {
  const result = evaluateInfrastructureProvider(validProfile({
    capabilities: {
      ...validProfile().capabilities,
      "network.metadata_protection": { status: "unsupported" },
    },
  }), requirements);
  assert.equal(result.eligible, false);
  assert.ok(result.rejectedReasons.some((reason) => reason.includes("network.metadata_protection")));
});

test("requires evidence references even when a capability is marked verified", () => {
  const result = evaluateInfrastructureProvider(validProfile({
    capabilities: {
      ...validProfile().capabilities,
      "network.egress_deny_by_default": { status: "verified" },
    },
  }), requirements);
  assert.equal(result.eligible, false);
  assert.ok(result.unverifiedRequirements.some((reason) => reason.includes("network.egress_deny_by_default")));
});
