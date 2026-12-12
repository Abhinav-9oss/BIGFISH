import test from "node:test";
import assert from "node:assert/strict";
import { selectComputeProvider } from "../dist/compute-broker.js";

const provider = (overrides = {}) => ({
  id: "shared-a", scope: "shared_free", state: "ready", capabilities: ["linux", "javascript"],
  priority: 10, accountConnected: false, userAuthorized: false, paidExecutionAllowed: false,
  estimatedCostMicros: 0, quotaRemaining: 3, ...overrides,
});
const request = { requiredCapabilities: ["linux"], allowPaidExecution: false, maxCostMicros: 0 };

test("prefers shared free compute while its quota is available", () => {
  const result = selectComputeProvider(request, [provider(), provider({ id: "personal", scope: "user_account", accountConnected: true, userAuthorized: true, priority: 1 })]);
  assert.equal(result.status, "selected");
  if (result.status === "selected") assert.equal(result.provider.id, "shared-a");
});

test("falls back to a connected, authorized personal account when shared quota is exhausted", () => {
  const result = selectComputeProvider(request, [
    provider({ quotaRemaining: 0 }),
    provider({ id: "personal", scope: "user_account", accountConnected: true, userAuthorized: true, priority: 1 }),
  ]);
  assert.equal(result.status, "selected");
  if (result.status === "selected") assert.equal(result.provider.id, "personal");
});

test("never uses a personal account without explicit authorization", () => {
  const result = selectComputeProvider(request, [provider({ quotaRemaining: 0 }), provider({ id: "personal", scope: "user_account", accountConnected: true, userAuthorized: false })]);
  assert.equal(result.status, "queued");
});

test("never starts paid compute without explicit request and provider permission", () => {
  const result = selectComputeProvider(request, [provider({ estimatedCostMicros: 1, paidExecutionAllowed: true, quotaRemaining: 10 })]);
  assert.equal(result.status, "queued");
});

test("uses browser fallback only when the required capabilities are supported", () => {
  const result = selectComputeProvider({ requiredCapabilities: ["javascript"], allowPaidExecution: false, maxCostMicros: 0 }, [
    provider({ quotaRemaining: 0 }),
    provider({ id: "browser", scope: "browser_local", capabilities: ["javascript"] }),
  ]);
  assert.equal(result.status, "browser_fallback");
});

test("does not claim browser can provide Linux", () => {
  const result = selectComputeProvider(request, [provider({ quotaRemaining: 0 }), provider({ id: "browser", scope: "browser_local", capabilities: ["javascript"] })]);
  assert.equal(result.status, "queued");
});
