import test from "node:test";
import assert from "node:assert/strict";
import {
  selectRuntimeProvider,
  validateRuntimeProvider,
  validateWorkerSpec,
  RuntimeBroker,
} from "../dist/index.js";

const requirements = {
  executionMode: "container",
  persistentBackgroundExecution: true,
  docker: true,
  outboundHttps: true,
  minimumMemoryMb: 512,
  minimumCpuCores: 0.5,
  minimumExecutionSeconds: 3600,
  preferredRegions: ["eu"],
  freeOnly: true,
  paymentMethodAllowed: false,
};

function provider(overrides = {}) {
  return {
    id: "free-eu",
    displayName: "Free EU Worker",
    kind: "hosted",
    health: "ready",
    capabilities: {
      executionModes: ["container"],
      persistentBackgroundExecution: true,
      durableLocalDisk: false,
      outboundHttps: true,
      docker: true,
      maxMemoryMb: 1024,
      maxCpuCores: 1,
      maxExecutionSeconds: 86400,
      regions: ["eu"],
    },
    maximumMonthlyCostUsd: 0,
    requiresPaymentMethod: false,
    hardCostCeiling: true,
    enabled: true,
    priority: 10,
    ...overrides,
  };
}

test("selects a compatible zero-cost provider without a payment method", () => {
  const result = selectRuntimeProvider([provider()], requirements);
  assert.equal(result.status, "selected");
  if (result.status === "selected") assert.equal(result.provider.id, "free-eu");
});

test("rejects a free tier that requires a payment method", () => {
  const result = selectRuntimeProvider([provider({ requiresPaymentMethod: true })], requirements);
  assert.equal(result.status, "unavailable");
  if (result.status === "unavailable") assert.equal(result.code, "COST_POLICY_UNSATISFIED");
});

test("rejects a free tier without a hard spending ceiling", () => {
  const result = selectRuntimeProvider([provider({ hardCostCeiling: false })], requirements);
  assert.equal(result.status, "unavailable");
});

test("rejects a provider that sleeps instead of persistent background execution", () => {
  const result = selectRuntimeProvider([provider({ capabilities: { ...provider().capabilities, persistentBackgroundExecution: false } })], requirements);
  assert.equal(result.status, "unavailable");
  if (result.status === "unavailable") assert.equal(result.code, "NO_COMPATIBLE_PROVIDER");
});

test("does not choose unhealthy, disabled or undersized providers", () => {
  const result = selectRuntimeProvider([
    provider({ health: "offline" }),
    provider({ id: "disabled", enabled: false }),
    provider({ id: "small", capabilities: { ...provider().capabilities, maxMemoryMb: 256 } }),
  ], requirements);
  assert.equal(result.status, "unavailable");
});

test("chooses lowest cost, then configured priority, deterministically", () => {
  const paidRequirements = { ...requirements, freeOnly: false, paymentMethodAllowed: true };
  const result = selectRuntimeProvider([
    provider({ id: "expensive", maximumMonthlyCostUsd: 12, requiresPaymentMethod: true, hardCostCeiling: true }),
    provider({ id: "cheap", maximumMonthlyCostUsd: 4, requiresPaymentMethod: true, hardCostCeiling: true }),
  ], paidRequirements);
  assert.equal(result.status, "selected");
  if (result.status === "selected") assert.equal(result.provider.id, "cheap");
});

test("rejects invalid provider capacity metadata", () => {
  const invalid = provider({ capabilities: { ...provider().capabilities, maxMemoryMb: -1 } });
  assert.ok(validateRuntimeProvider(invalid).length > 0);
});

test("worker spec cannot exceed provider resources or include inline secrets", () => {
  const p = provider();
  const base = {
    workerId: "worker-1",
    providerId: p.id,
    image: "ghcr.io/example/bigfish-worker:stable",
    region: "eu",
    cpuCores: 0.5,
    memoryMb: 512,
    environment: { NODE_ENV: "production" },
    secretReferences: ["BIGFISH_WORKER_TOKEN"],
    maximumMonthlyCostUsd: 0,
  };
  assert.deepEqual(validateWorkerSpec(base, p), []);
  assert.ok(validateWorkerSpec({ ...base, memoryMb: 2048 }, p).some((error) => error.includes("memory")));
  assert.ok(validateWorkerSpec({ ...base, environment: { API_KEY: "plaintext-secret" } }, p).some((error) => error.includes("secret")));
  assert.ok(validateWorkerSpec({ ...base, environment: { BIGFISH_WORKER_TOKEN: "abc123" } }, p).some((error) => error.includes("secret")));
  assert.ok(validateWorkerSpec({ ...base, region: "us-east" }, p).some((error) => error.includes("region")));
});


test("broker rechecks live capabilities before provisioning", async () => {
  const p = provider();
  let provisionCalls = 0;
  const adapter = {
    providerId: p.id,
    async inspectCapabilities() { return { ...p.capabilities, maxMemoryMb: 256 }; },
    async provisionWorker() { provisionCalls += 1; return { workerId: "worker-1", providerId: p.id, state: "starting", healthy: false, observedAt: new Date().toISOString() }; },
    async inspectWorker() { throw new Error("not used"); },
    async stopWorker() {},
    async deleteWorker() {},
  };
  const broker = new RuntimeBroker({
    async list() { return [p]; },
    adapterFor(id) { return id === p.id ? adapter : null; },
  }, requirements);
  await assert.rejects(() => broker.provision({
    workerId: "worker-1", providerId: p.id, image: "ghcr.io/example/bigfish-worker:stable",
    cpuCores: 0.5, memoryMb: 512, environment: { NODE_ENV: "production" },
    secretReferences: ["BIGFISH_WORKER_TOKEN"], maximumMonthlyCostUsd: 0,
  }), /Live provider capabilities/);
  assert.equal(provisionCalls, 0);
});

test("broker provisions only through the adapter matching the selected provider", async () => {
  const p = provider();
  const adapter = {
    providerId: p.id,
    async inspectCapabilities() { return p.capabilities; },
    async provisionWorker(spec) { return { workerId: spec.workerId, providerId: p.id, state: "starting", healthy: false, observedAt: new Date().toISOString() }; },
    async inspectWorker() { throw new Error("not used"); },
    async stopWorker() {},
    async deleteWorker() {},
  };
  const broker = new RuntimeBroker({
    async list() { return [p]; },
    adapterFor(id) { return id === p.id ? adapter : null; },
  }, requirements);
  const snapshot = await broker.provision({
    workerId: "worker-1", providerId: p.id, image: "ghcr.io/example/bigfish-worker:stable",
    cpuCores: 0.5, memoryMb: 512, environment: { NODE_ENV: "production" },
    secretReferences: ["BIGFISH_WORKER_TOKEN"], maximumMonthlyCostUsd: 0,
  });
  assert.equal(snapshot.workerId, "worker-1");
  assert.equal(snapshot.providerId, p.id);
});


test("broker rejects live region and execution-duration drift", async () => {
  const p = provider();
  const adapter = {
    providerId: p.id,
    async inspectCapabilities() { return { ...p.capabilities, regions: ["us"], maxExecutionSeconds: 60 }; },
    async provisionWorker() { throw new Error("must not provision"); },
    async inspectWorker() { throw new Error("not used"); },
    async stopWorker() {},
    async deleteWorker() {},
  };
  const broker = new RuntimeBroker({
    async list() { return [p]; },
    adapterFor(id) { return id === p.id ? adapter : null; },
  }, requirements);
  await assert.rejects(() => broker.provision({
    workerId: "worker-region-test", providerId: p.id, image: "ghcr.io/example/bigfish-worker:stable",
    region: "eu", cpuCores: 0.5, memoryMb: 512, environment: { NODE_ENV: "production" },
    secretReferences: ["BIGFISH_WORKER_TOKEN"], maximumMonthlyCostUsd: 0,
  }), /Live provider capabilities/);
});
