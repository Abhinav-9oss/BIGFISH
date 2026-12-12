import assert from "node:assert/strict";
import { test } from "node:test";
import { hasNodeCapacity, isNodeEligible, selectComputeNode } from "../dist/compute.js";

const owner = "owner-a";
const browser = {
  id: "browser-1", ownerId: owner, workspaceId: "workspace-a", type: "browser",
  state: "online", lastSeenAt: "2026-12-11T12:00:00.000Z",
  capabilities: { taskClasses: ["private_local","public_batch"], modelIds: ["qwen-local"], webgpu: true, wasm: true, memoryMb: 4096, concurrency: 1 },
  volunteerConsent: false, sandboxVerified: false,
};
const native = {
  ...browser, id: "native-1", type: "native",
  capabilities: { ...browser.capabilities, modelIds: ["qwen-local","llama-local"] },
};
const volunteer = {
  ...browser, id: "volunteer-1", ownerId: "other-owner", type: "volunteer",
  capabilities: { taskClasses: ["volunteer_safe","public_batch"], modelIds: ["qwen-local"], webgpu: false, wasm: true, memoryMb: 8192, concurrency: 1, sandboxVersion: "sandbox-v1" },
  volunteerConsent: true, sandboxVerified: true,
};

test("private tasks only select an owner-controlled node", () => {
  const task = { taskClass: "private_local", ownerId: owner, modelId: "qwen-local" };
  assert.equal(isNodeEligible(volunteer, task), false);
  assert.equal(selectComputeNode([volunteer, native, browser], task)?.id, "browser-1");
});

test("volunteer execution fails closed until an attested sandbox and sanitized task transport ship", () => {
  const task = { taskClass: "volunteer_safe", ownerId: owner, modelId: "qwen-local", allowVolunteer: true };
  assert.equal(isNodeEligible(volunteer, task), false);
  assert.equal(isNodeEligible({ ...volunteer, volunteerConsent: false }, task), false);
  assert.equal(isNodeEligible({ ...volunteer, sandboxVerified: false }, task), false);
  assert.equal(isNodeEligible(volunteer, { ...task, allowVolunteer: false }), false);
  assert.equal(isNodeEligible(volunteer, { ...task, taskClass: "private_local" }), false);
});

test("scheduler prefers browser then native and never dispatches to volunteers", () => {
  const task = { taskClass: "public_batch", ownerId: owner, modelId: "qwen-local", allowVolunteer: true };
  assert.equal(selectComputeNode([volunteer, native, browser], task)?.id, "browser-1");
  assert.equal(selectComputeNode([volunteer, native], task)?.id, "native-1");
  assert.equal(selectComputeNode([volunteer], task), null);
});

test("offline and undersized nodes are never selected", () => {
  const task = { taskClass: "public_batch", ownerId: owner, minMemoryMb: 8192 };
  assert.equal(selectComputeNode([{ ...browser, state: "offline" }], task), null);
  assert.equal(selectComputeNode([browser], task), null);
});

test("node capacity respects its configured concurrency ceiling", () => {
  assert.equal(hasNodeCapacity(browser, 0), true);
  assert.equal(hasNodeCapacity(browser, 1), false);
  assert.equal(hasNodeCapacity({ ...browser, capabilities: { ...browser.capabilities, concurrency: 2 } }, 1), true);
  assert.equal(hasNodeCapacity(browser, -1), false);
});
