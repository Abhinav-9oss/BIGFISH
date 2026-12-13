import test from "node:test";
import assert from "node:assert/strict";
import { selectModelRoute, estimateCostUsd, canExecuteTool, mayUseForTraining, CloudflareWorkersAIAdapter, LocalModelRuntimeAdapter, OpenAICompatibleAdapter, IntelligenceOrchestrator, AgentExecutionEngine } from "../dist/index.js";

const capabilities = { streaming: true, tools: true, vision: false, embeddings: false };
const request = { messages: [], taskType: "chat", preferredMode: "automatic" };
const policy = { mode: "automatic", allowManagedProviders: true, allowExternalFallback: true, maxCostPerRequestUsd: 1, maxDailySpendUsd: 10 };
const usage = { spendTodayUsd: 0, maxInputTokens: 1000, maxOutputTokens: 1000 };
const model = (id, kind, extra = {}) => ({
  id, providerId: id, modelId: id, kind, enabled: true, health: "ready",
  managedCredentialReady: kind !== "local", userApiKeyRequired: false,
  capabilities, inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 1,
  priority: 1, ...extra
});

test("automatic routing prefers a ready local model", () => {
  const decision = selectModelRoute(request, [model("managed-1", "managed"), model("local-1", "local", { managedCredentialReady: false })], policy, usage);
  assert.equal(decision.status, "selected");
  if (decision.status === "selected") assert.equal(decision.model.kind, "local");
});

test("automatic routing falls back to platform-managed inference", () => {
  const decision = selectModelRoute(request, [model("managed-1", "managed")], policy, usage);
  assert.equal(decision.status, "selected");
  if (decision.status === "selected") assert.equal(decision.model.providerId, "managed-1");
});

test("routing rejects models requiring a user API key", () => {
  const decision = selectModelRoute(request, [model("bring-your-own-key", "external", { userApiKeyRequired: true })], policy, usage);
  assert.equal(decision.status, "unavailable");
  if (decision.status === "unavailable") assert.equal(decision.code, "NO_ELIGIBLE_MODEL");
});

test("routing rejects unknown model pricing", () => {
  const decision = selectModelRoute(request, [model("unknown-price", "managed", { inputUsdPerMillionTokens: undefined })], policy, usage);
  assert.equal(decision.status, "unavailable");
  if (decision.status === "unavailable") assert.equal(decision.code, "COST_UNKNOWN");
});

test("routing enforces per-request and daily budgets", () => {
  const expensive = model("expensive", "managed", { inputUsdPerMillionTokens: 1_000_000, outputUsdPerMillionTokens: 1_000_000 });
  const requestLimit = selectModelRoute(request, [expensive], policy, usage);
  assert.equal(requestLimit.status, "unavailable");
  if (requestLimit.status === "unavailable") assert.equal(requestLimit.code, "REQUEST_BUDGET_EXCEEDED");
  const dailyLimit = selectModelRoute(request, [model("cheap", "managed")], policy, { ...usage, spendTodayUsd: 10 });
  assert.equal(dailyLimit.status, "unavailable");
  if (dailyLimit.status === "unavailable") assert.equal(dailyLimit.code, "DAILY_BUDGET_EXCEEDED");
});

test("tools requiring approval cannot execute automatically", () => {
  assert.equal(canExecuteTool("browser.open", [{ toolId: "browser.open", allowed: true, requiresApproval: true }]), false);
  assert.equal(canExecuteTool("memory.search", [{ toolId: "memory.search", allowed: true, requiresApproval: false }]), true);
});

test("training requires both explicit consent and approved provenance", () => {
  const record = { id: "m1", workspaceId: "w1", scope: "user", content: "approved", source: "user_approved_summary", createdAt: "2026-01-01T00:00:00Z", trainingConsent: true };
  assert.equal(mayUseForTraining(record, true), true);
  assert.equal(mayUseForTraining(record, false), false);
  assert.equal(mayUseForTraining({ ...record, source: "user_created" }, true), false);
});


test("Workers AI adapter normalizes provider response and usage", async () => {
  const adapter = new CloudflareWorkersAIAdapter({
    run: async () => ({ response: "hello from model", usage: { input_tokens: 7, output_tokens: 4 } })
  });
  const result = await adapter.invoke("test-model", [], 128);
  assert.equal(result.content, "hello from model");
  assert.equal(result.inputTokens, 7);
  assert.equal(result.outputTokens, 4);
});

test("OpenAI-compatible adapters reject insecure provider endpoints", () => {
  assert.throws(() => new OpenAICompatibleAdapter("provider", "server-secret", "http://provider.invalid/v1"), /HTTPS/);
  assert.throws(() => new OpenAICompatibleAdapter("provider", "", "https://provider.invalid/v1"), /credential/);
});

test("orchestrator reserves spend and releases failed routes before fallback", async () => {
  const models = [
    model("primary-model", "managed", { providerId: "primary-provider", priority: 1 }),
    model("backup-model", "managed", { providerId: "backup-provider", priority: 2 })
  ];
  const calls = { reserved: [], released: [], settled: [] };
  const ledger = {
    getWorkspaceUsage: async () => ({ spendTodayUsd: 0 }),
    reserve: async (_workspaceId, id, amount) => { calls.reserved.push({ id, amount }); return true; },
    release: async (_workspaceId, id) => { calls.released.push(id); },
    settle: async (_workspaceId, id, selected, inputTokens, outputTokens, cost) => { calls.settled.push({ id, providerId: selected.providerId, inputTokens, outputTokens, cost }); }
  };
  const adapters = new Map([
    ["primary-provider", { providerId: "primary-provider", invoke: async () => { throw new Error("temporary provider failure"); } }],
    ["backup-provider", { providerId: "backup-provider", invoke: async () => ({ content: "fallback response", inputTokens: 100, outputTokens: 50 }) }]
  ]);
  const orchestrator = new IntelligenceOrchestrator(
    { list: async () => models },
    adapters,
    ledger,
    policy
  );
  const result = await orchestrator.execute("workspace-1", request, 1000, 1000);
  assert.equal(result.content, "fallback response");
  assert.equal(result.providerId, "backup-provider");
  assert.equal(result.fallbackUsed, true);
  assert.equal(calls.reserved.length, 2);
  assert.equal(calls.released.length, 1);
  assert.equal(calls.settled.length, 1);
  assert.equal(calls.settled[0].providerId, "backup-provider");
});


test("provider adapters refuse responses without billable usage metadata", async () => {
  const adapter = new CloudflareWorkersAIAdapter({ run: async () => ({ response: "unmetered output" }) });
  await assert.rejects(adapter.invoke("test-model", [], 64), /verifiable token usage/);
});


test("agent engine completes an active agent task through the model executor", async () => {
  const claimed = { id: "task-1", workspace_id: "workspace-1", agent_id: "agent-1", title: "Draft a plan", input_json: JSON.stringify({ instructions: "Make a short plan." }), attempt_count: 1, max_attempts: 3, worker_id: "worker-1:lease" };
  let saved = null;
  let modelCalled = false;
  const engine = new AgentExecutionEngine(
    {
      claimNext: async () => claimed,
      complete: async (_task, result) => { saved = result; return true; },
      fail: async () => "failed"
    },
    { get: async () => ({ id: "agent-1", workspaceId: "workspace-1", name: "Planner", description: "Plans tasks", role: "planning", status: "active" }) },
    { execute: async (_workspace, request) => {
      modelCalled = true;
      assert.equal(request.taskType, "agent");
      assert.match(request.messages[1].content, /Make a short plan/);
      return { content: "1. Plan", providerId: "managed", modelId: "test-model", inputTokens: 20, outputTokens: 10, estimatedCostUsd: 0.001, fallbackUsed: false };
    } }
  );
  const result = await engine.executeNext("workspace-1", "worker-1");
  assert.equal(result.status, "completed");
  assert.equal(modelCalled, true);
  assert.equal(saved.content, "1. Plan");
});

test("agent engine does not run draft agents", async () => {
  let modelCalled = false;
  let failureCode = "";
  const claimed = { id: "task-2", workspace_id: "workspace-1", agent_id: "agent-2", title: "Task", input_json: "{}", attempt_count: 1, max_attempts: 3, worker_id: "worker-1:lease" };
  const engine = new AgentExecutionEngine(
    { claimNext: async () => claimed, complete: async () => true, fail: async (_task, code) => { failureCode = code; return "failed"; } },
    { get: async () => ({ id: "agent-2", workspaceId: "workspace-1", name: "Draft", description: "", role: "general", status: "draft" }) },
    { execute: async () => { modelCalled = true; throw new Error("should not execute"); } }
  );
  const result = await engine.executeNext("workspace-1", "worker-1");
  assert.equal(result.status, "failed");
  assert.equal(failureCode, "AGENT_NOT_ACTIVE");
  assert.equal(modelCalled, false);
});

test("agent engine returns idle when there is no queued task", async () => {
  const engine = new AgentExecutionEngine(
    { claimNext: async () => null, complete: async () => true, fail: async () => "failed" },
    { get: async () => null },
    { execute: async () => { throw new Error("not called"); } }
  );
  const result = await engine.executeNext("workspace-1", "worker-1");
  assert.deepEqual(result, { status: "idle" });
});


test("local runtime adapter checks model availability before inference", async () => {
  let invoked = false;
  const adapter = new LocalModelRuntimeAdapter({
    health: async () => ({ ready: true, modelIds: ["small-local-model"], availableMemoryMb: 2048 }),
    run: async () => { invoked = true; return { response: "local response", usage: { input_tokens: 12, output_tokens: 8 } }; }
  });
  const health = await adapter.healthCheck();
  assert.equal(health.ready, true);
  assert.deepEqual(health.modelIds, ["small-local-model"]);
  const result = await adapter.invoke("small-local-model", [], 128);
  assert.equal(result.content, "local response");
  assert.equal(invoked, true);
});

test("local runtime adapter refuses models that are not loaded", async () => {
  const adapter = new LocalModelRuntimeAdapter({
    health: async () => ({ ready: true, modelIds: [] }),
    run: async () => ({ response: "should not run", usage: { input_tokens: 1, output_tokens: 1 } })
  });
  await assert.rejects(adapter.invoke("missing-model", [], 64), /not ready/);
});


test("agent engine delegates only to an active direct report and records child task IDs", async () => {
  const claimed = {
    id: "parent-1", workspace_id: "workspace-1", agent_id: "manager-1", title: "Research project",
    input_json: JSON.stringify({ instructions: "Research and summarize." }), attempt_count: 1, max_attempts: 3,
    worker_id: "worker-1:lease", delegation_depth: 0, parent_task_id: null
  };
  const created = [];
  let saved = null;
  const engine = new AgentExecutionEngine(
    {
      claimNext: async () => claimed,
      createDelegated: async (_parent, agentId, title, instructions, key) => {
        created.push({ agentId, title, instructions, key });
        return "child-task-1";
      },
      complete: async (_task, result) => { saved = result; return true; },
      fail: async () => "failed"
    },
    {
      get: async (_workspace, id) => id === "manager-1"
        ? { id, workspaceId: "workspace-1", name: "Manager", description: "", role: "planning", status: "active", managerAgentId: null, allowDelegation: true }
        : { id, workspaceId: "workspace-1", name: "Researcher", description: "", role: "research", status: "active", managerAgentId: "manager-1", allowDelegation: false },
      listDirectReports: async () => [{ id: "researcher-1", name: "Researcher" }]
    },
    {
      execute: async () => ({
        content: JSON.stringify({
          content: "I delegated the research work.",
          delegations: [{ agentId: "researcher-1", title: "Research sources", instructions: "Find reliable sources." }]
        }),
        providerId: "local", modelId: "qwen2.5:3b", inputTokens: 20, outputTokens: 15,
        estimatedCostUsd: 0, fallbackUsed: false
      })
    }
  );
  const result = await engine.executeNext("workspace-1", "worker-1");
  assert.equal(result.status, "completed");
  assert.deepEqual(result.delegatedTaskIds, ["child-task-1"]);
  assert.equal(created.length, 1);
  assert.equal(created[0].agentId, "researcher-1");
  assert.deepEqual(saved.delegatedTaskIds, ["child-task-1"]);
  assert.equal(saved.content, "I delegated the research work.");
});

test("agent engine refuses delegation beyond direct reports", async () => {
  const claimed = {
    id: "parent-2", workspace_id: "workspace-1", agent_id: "manager-1", title: "Task",
    input_json: "{}", attempt_count: 1, max_attempts: 3, worker_id: "worker-2:lease",
    delegation_depth: 0, parent_task_id: null
  };
  let created = 0;
  const engine = new AgentExecutionEngine(
    {
      claimNext: async () => claimed,
      createDelegated: async () => { created += 1; return "unexpected"; },
      complete: async () => true,
      fail: async () => "failed"
    },
    {
      get: async () => ({ id: "manager-1", workspaceId: "workspace-1", name: "Manager", description: "", role: "planning", status: "active", managerAgentId: null, allowDelegation: true }),
      listDirectReports: async () => [{ id: "real-report", name: "Real report" }]
    },
    { execute: async () => ({
      content: JSON.stringify({ content: "Done.", delegations: [{ agentId: "other-workspace-agent", title: "Try", instructions: "No." }] }),
      providerId: "local", modelId: "local", inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, fallbackUsed: false
    }) }
  );
  const result = await engine.executeNext("workspace-1", "worker-2");
  assert.equal(result.status, "completed");
  assert.equal(created, 0);
});


// Budget-aware fallback regression coverage.
test("routing skips an unknown-price preferred model and selects a verified fallback", () => {
  const decision = selectModelRoute(request, [
    model("unknown-primary", "local", { inputUsdPerMillionTokens: undefined, priority: 1 }),
    model("priced-backup", "managed", { priority: 2 })
  ], policy, usage);
  assert.equal(decision.status, "selected");
  if (decision.status === "selected") {
    assert.equal(decision.model.id, "priced-backup");
    assert.deepEqual(decision.fallbackModelIds, []);
  }
});

test("routing skips an over-budget preferred model and retains affordable fallbacks", () => {
  const decision = selectModelRoute(request, [
    model("expensive-primary", "managed", { inputUsdPerMillionTokens: 1_000_000, outputUsdPerMillionTokens: 1_000_000, priority: 1 }),
    model("affordable-backup", "managed", { priority: 2 }),
    model("second-backup", "managed", { priority: 3 })
  ], policy, usage);
  assert.equal(decision.status, "selected");
  if (decision.status === "selected") {
    assert.equal(decision.model.id, "affordable-backup");
    assert.deepEqual(decision.fallbackModelIds, ["second-backup"]);
  }
});

test("zero-cost local inference remains available when the daily paid budget is zero", () => {
  const zeroBudgetPolicy = { ...policy, maxDailySpendUsd: 0, maxCostPerRequestUsd: 0 };
  const decision = selectModelRoute(request, [
    model("free-local", "local", { inputUsdPerMillionTokens: 0, outputUsdPerMillionTokens: 0 })
  ], zeroBudgetPolicy, { ...usage, spendTodayUsd: 0 });
  assert.equal(decision.status, "selected");
  if (decision.status === "selected") assert.equal(decision.estimatedCostUsd, 0);
});

test("zero-cost local inference remains available after the paid daily budget is exhausted", () => {
  const decision = selectModelRoute(request, [
    model("free-local", "local", { inputUsdPerMillionTokens: 0, outputUsdPerMillionTokens: 0 }),
    model("paid-backup", "managed", { priority: 2 })
  ], { ...policy, maxDailySpendUsd: 10 }, { ...usage, spendTodayUsd: 10 });
  assert.equal(decision.status, "selected");
  if (decision.status === "selected") {
    assert.equal(decision.model.id, "free-local");
    assert.deepEqual(decision.fallbackModelIds, []);
  }
});

test("routing fails closed for invalid cost metadata and token budgets", () => {
  assert.equal(estimateCostUsd(model("negative-price", "managed", { inputUsdPerMillionTokens: -1 }), 1, 1), null);
  assert.equal(estimateCostUsd(model("infinite-price", "managed", { outputUsdPerMillionTokens: Infinity }), 1, 1), null);
  assert.equal(estimateCostUsd(model("fractional-tokens", "managed"), 1.5, 1), null);
});

test("routing fails closed when budget configuration is invalid", () => {
  const negativeCap = selectModelRoute(request, [model("local", "local")], { ...policy, maxCostPerRequestUsd: -1 }, usage);
  assert.equal(negativeCap.status, "unavailable");
  if (negativeCap.status === "unavailable") assert.equal(negativeCap.code, "REQUEST_BUDGET_EXCEEDED");
  const invalidSpend = selectModelRoute(request, [model("local", "local")], policy, { ...usage, spendTodayUsd: Number.NaN });
  assert.equal(invalidSpend.status, "unavailable");
  if (invalidSpend.status === "unavailable") assert.equal(invalidSpend.code, "DAILY_BUDGET_EXCEEDED");
});


test("routing marks an affordable secondary model as a fallback when the preferred model is excluded", () => {
  const decision = selectModelRoute(request, [
    model("unknown-primary", "local", { inputUsdPerMillionTokens: undefined, priority: 1 }),
    model("priced-backup", "managed", { priority: 2 })
  ], policy, usage);
  assert.equal(decision.status, "selected");
  if (decision.status === "selected") assert.equal(decision.fallbackUsed, true);
});
