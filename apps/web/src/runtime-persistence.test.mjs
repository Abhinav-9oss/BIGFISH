import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearRuntimeCheckpoint,
  loadRuntimeCheckpoint,
  loadRuntimeSettings,
  markRuntimeInterrupted,
  saveRuntimeCheckpoint,
  saveRuntimeSettings,
} from "./runtime-persistence.mjs";

const values = new Map();
globalThis.localStorage = {
  getItem(key) { return values.has(key) ? values.get(key) : null; },
  setItem(key, value) { values.set(key, String(value)); },
  removeItem(key) { values.delete(key); },
};

test("runtime settings default safely and round-trip only supported values", () => {
  assert.deepEqual(loadRuntimeSettings(), { autoResume: false, device: "webgpu" });
  assert.equal(saveRuntimeSettings({ autoResume: true, device: "wasm", token: "must-not-persist" }), true);
  assert.deepEqual(loadRuntimeSettings(), { autoResume: true, device: "wasm" });
  const stored = JSON.parse(values.get("bigfish.runtime.settings.v1"));
  assert.deepEqual(stored, { autoResume: true, device: "wasm" });
  assert.equal("token" in stored, false);
});

test("runtime checkpoint stores bounded metadata only and marks interruption", () => {
  const checkpoint = {
    taskId: "task-12345678",
    title: "Local runtime recovery",
    startedAt: new Date().toISOString(),
    state: "running",
    prompt: "must-not-persist",
    result: "must-not-persist",
    token: "must-not-persist",
  };
  assert.equal(saveRuntimeCheckpoint(checkpoint), true);
  assert.deepEqual(loadRuntimeCheckpoint(), {
    taskId: checkpoint.taskId,
    title: checkpoint.title,
    startedAt: checkpoint.startedAt,
    state: "running",
  });
  const stored = JSON.parse(values.get("bigfish.runtime.checkpoint.v1"));
  assert.deepEqual(Object.keys(stored).sort(), ["startedAt", "state", "taskId", "title"]);
  markRuntimeInterrupted();
  assert.equal(loadRuntimeCheckpoint().state, "interrupted");
  clearRuntimeCheckpoint();
  assert.equal(loadRuntimeCheckpoint(), null);
});

test("invalid or oversized checkpoint metadata is rejected", () => {
  assert.equal(saveRuntimeCheckpoint({ taskId: "x".repeat(81), title: "x", startedAt: new Date().toISOString(), state: "running" }), false);
  assert.equal(saveRuntimeCheckpoint({ taskId: "valid-task-id", title: "x".repeat(161), startedAt: new Date().toISOString(), state: "running" }), false);
  assert.equal(saveRuntimeCheckpoint({ taskId: "valid-task-id", title: "x", startedAt: "not-a-date", state: "running" }), false);
  values.set("bigfish.runtime.checkpoint.v1", JSON.stringify({ taskId: "x", title: "y", startedAt: "bad", state: "running" }));
  assert.equal(loadRuntimeCheckpoint(), null);
});

test("storage failures degrade without throwing", () => {
  const original = globalThis.localStorage;
  globalThis.localStorage = undefined;
  assert.deepEqual(loadRuntimeSettings(), { autoResume: false, device: "webgpu" });
  assert.equal(saveRuntimeSettings({ autoResume: true, device: "webgpu" }), false);
  assert.equal(saveRuntimeCheckpoint({ taskId: "task-12345678", title: "x", startedAt: new Date().toISOString(), state: "running" }), false);
  assert.doesNotThrow(() => markRuntimeInterrupted());
  assert.doesNotThrow(() => clearRuntimeCheckpoint());
  globalThis.localStorage = original;
});
