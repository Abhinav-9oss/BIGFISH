import test from "node:test";
import assert from "node:assert/strict";
import { selectModelRoute, canExecuteTool, mayUseForTraining } from "../dist/index.js";

const capabilities = { streaming: true, tools: true, vision: false, embeddings: false };
const request = { messages: [], taskType: "chat", preferredMode: "automatic" };
const policy = { mode: "automatic", allowManagedProviders: true, allowExternalFallback: true, maxCostPerRequestUsd: 1, maxDailySpendUsd: 10 };
const usage = { spendTodayUsd: 0, estimatedInputTokens: 1000, maxOutputTokens: 1000 };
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
