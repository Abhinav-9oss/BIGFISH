import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateInfrastructureProvider } from "../dist/infrastructure.js";

const requirements = {
  maxMonthlyCostUsd: 0,
  requireHardBillingStop: true,
  disallowPaymentMethod: true,
  requiredCapabilities: [],
};

function profile(estimatedMonthlyCostUsd) {
  return {
    providerId: "test-provider",
    displayName: "Test Provider",
    pricingModel: "free_only",
    billingOverrunBehavior: "hard_stop_no_charge",
    paymentMethodRequired: false,
    estimatedMonthlyCostUsd,
    capabilities: {},
  };
}

test("rejects negative monthly cost estimates", () => {
  const result = evaluateInfrastructureProvider(profile(-0.01), requirements);
  assert.equal(result.eligible, false);
  assert.ok(result.rejectedReasons.some((reason) => reason.includes("non-negative")));
});

test("rejects non-finite monthly cost estimates", () => {
  for (const cost of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const result = evaluateInfrastructureProvider(profile(cost), requirements);
    assert.equal(result.eligible, false);
    assert.ok(result.rejectedReasons.some((reason) => reason.includes("finite")));
  }
});
