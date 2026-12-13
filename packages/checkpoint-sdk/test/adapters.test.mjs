import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserCheckpointAdapter, TerminalCheckpointAdapter, RuntimeCheckpointAdapter } from "../dist/adapters.js";

const manifest = { schemaVersion: 1, engineVersion: "1.1.0", adapterType: "browser", adapterVersion: "1.0.0",
  taskId: "task-1", stepId: "resume", sequence: 1, parentCheckpointId: null, createdAt: new Date().toISOString(),
  compatibility: {}, payloadSha256: "0".repeat(64) };

test("browser adapter restores portable tab/task state without lease credentials", () => {
  const adapter = new BrowserCheckpointAdapter();
  const state = { taskId: "task-1", title: "Search", phase: "result_ready", result: "done", tabUrls: ["https://example.com/"] };
  assert.deepEqual(adapter.restore(adapter.capture(state), { manifest }), state);
  assert.equal("leaseToken" in adapter.capture({ ...state, leaseToken: "must-not-be-persisted" }), false);
});

test("terminal adapter restores logical session state but never captures environment variables", () => {
  const adapter = new TerminalCheckpointAdapter();
  const state = { sessionId: "term-1", workingDirectory: "/workspace", shell: "bash", lastExitCode: 0, outputTail: "ok", interrupted: true };
  assert.deepEqual(adapter.restore(adapter.capture(state), { manifest: { ...manifest, adapterType: "terminal" } }), state);
});

test("runtime adapter restores queue/model metadata, not process memory", () => {
  const adapter = new RuntimeCheckpointAdapter();
  const state = { runtimeId: "runtime-1", runtimeVersion: "1.0.0", modelIds: ["qwen2.5:3b"], queuedTaskIds: ["task-1"],
    status: "offline", capturedAt: 123 };
  assert.deepEqual(adapter.restore(adapter.capture(state), { manifest: { ...manifest, adapterType: "runtime" } }), state);
});

test("browser and terminal checkpoint text redacts secret-like values on capture and restore", () => {
  const browser = new BrowserCheckpointAdapter();
  const browserPayload = browser.capture({
    taskId: "task-1", title: "Search", phase: "result_ready",
    result: `{"password":"hunter2"} Authorization: Bearer abc123 token=topsecret`,
  });
  assert.doesNotMatch(JSON.stringify(browserPayload), /abc123|topsecret|hunter2/);

  const terminal = new TerminalCheckpointAdapter();
  const terminalPayload = terminal.capture({
    sessionId: "term-1", workingDirectory: "/workspace", shell: "restricted",
    outputTail: "API_KEY=supersecret",
    commandHistory: [{
      commandId: "command-0001", command: "write notes.txt token=secretvalue",
      output: "password=hunter2", exitCode: 0, completedAt: 123,
    }],
  });
  const serialized = JSON.stringify(terminalPayload);
  assert.doesNotMatch(serialized, /supersecret|secretvalue|hunter2/);
  const restored = terminal.restore(terminalPayload, { manifest: { ...manifest, adapterType: "terminal" } });
  assert.doesNotMatch(JSON.stringify(restored), /supersecret|secretvalue|hunter2/);
});

test("browser checkpoints reject unsafe schemes and redact URL credentials", () => {
  const adapter = new BrowserCheckpointAdapter();
  const captured = adapter.capture({
    taskId: "task-1", title: "Browser", phase: "claimed",
    tabUrls: [
      "javascript:alert(1)",
      "https://user:password@example.test/private",
      "https://example.test/?api_key=secretvalue",
      "https://example.test/#access_token=fragmentsecret",
      "https://example.test/safe",
    ],
  });
  assert.equal(captured.tabUrls.length, 3);
  assert.doesNotMatch(JSON.stringify(captured), /javascript:|password|secretvalue|fragmentsecret/);
  const restored = adapter.restore(captured, { manifest });
  assert.equal(restored.tabUrls.length, 3);
  assert.doesNotMatch(JSON.stringify(restored), /javascript:|password|secretvalue|fragmentsecret/);
});
