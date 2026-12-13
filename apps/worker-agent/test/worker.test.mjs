import test from "node:test";
import assert from "node:assert/strict";
import { createWorkerClient, runOnce, runLoop } from "../src/worker.mjs";

const baseEnv = {
  BIGFISH_API_URL: "https://api.example.test",
  BIGFISH_WORKSPACE_ID: "workspace_123",
  BIGFISH_WORKER_ID: "node-01",
  BIGFISH_WORKER_TOKEN: "x".repeat(48),
  LOCAL_RUNTIME_URL: "http://127.0.0.1:8788",
  LOCAL_RUNTIME_TOKEN: "runtime-secret",
  LOCAL_MODEL_ID: "qwen2.5:3b",
};

test("worker rejects insecure non-loopback endpoints and weak worker tokens", () => {
  assert.throws(() => createWorkerClient({ ...baseEnv, BIGFISH_API_URL: "http://api.example.test" }), /HTTPS/);
  assert.throws(() => createWorkerClient({ ...baseEnv, BIGFISH_WORKER_TOKEN: "short" }), /at least 32/);
});

test("worker claims, checkpoints and completes a task", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/v1/worker/claim")) return Response.json({ claim: {
      task: { id: "task-12345678", title: "Test task", input: { instructions: "Do the task" } },
      leaseToken: "outbound:node-01:lease",
      agent: { id: "agent-1", name: "Test Agent", role: "helper", description: "Testing" },
      checkpoint: null,
    } });
    if (url.endsWith("/v1/chat/completions")) return Response.json({ choices: [{ message: { content: "Task complete." } }] });
    if (url.endsWith("/v1/worker/checkpoint")) return Response.json({ saved: true, version: 1 });
    if (url.endsWith("/v1/worker/complete")) return Response.json({ status: "succeeded" });
    throw new Error("Unexpected request: " + url);
  };
  const client = createWorkerClient(baseEnv, fetchImpl);
  const result = await runOnce(client, { heartbeatIntervalMs: 60000 });
  assert.equal(result.status, "completed");
  assert.equal(calls.filter((call) => call.url.endsWith("/v1/worker/checkpoint")).length, 1);
  assert.equal(calls.filter((call) => call.url.endsWith("/v1/worker/complete")).length, 1);
  assert.match(calls[0].init.headers.Authorization, /^Bearer /);
  assert.equal(calls[0].init.headers["X-BIGFISH-Worker-ID"], "node-01");
  assert.equal(calls[0].init.headers["X-BIGFISH-Workspace-ID"], "workspace_123");
});

test("worker resumes completed inference from checkpoint without calling the model again", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/v1/worker/claim")) return Response.json({ claim: {
      task: { id: "task-12345678", title: "Resume task", input: { instructions: "Do it" } },
      leaseToken: "outbound:node-01:lease",
      agent: { id: "agent-1", name: "Test Agent", role: "helper", description: "Testing" },
      checkpoint: { version: 2, completedStepIds: ["model-output"], state: { content: "Already computed." } },
    } });
    if (url.endsWith("/v1/worker/complete")) return Response.json({ status: "succeeded" });
    throw new Error("Unexpected request: " + url);
  };
  const client = createWorkerClient(baseEnv, fetchImpl);
  const result = await runOnce(client, { heartbeatIntervalMs: 60000 });
  assert.equal(result.status, "completed");
  assert.equal(calls.some((url) => url.endsWith("/v1/chat/completions")), false);
  assert.equal(calls.some((url) => url.endsWith("/v1/worker/checkpoint")), false);
});

test("worker does not complete a task after losing its lease", async () => {
  let completeCalled = false;
  const claim = {
    task: { id: "task-12345678", title: "Long task", input: { instructions: "Do it" } },
    leaseToken: "outbound:node-01:lease",
    agent: { id: "agent-1", name: "Test Agent", role: "helper", description: "Testing" },
    checkpoint: null,
  };
  const client = {
    async claim() { return claim; },
    async heartbeat() { throw new Error("LEASE_LOST"); },
    async infer() { return new Promise((resolve) => setTimeout(() => resolve("Too late"), 30)); },
    async complete() { completeCalled = true; },
    async fail() { return { status: "lease_lost" }; },
  };
  const result = await runOnce(client, { heartbeatIntervalMs: 5 });
  assert.equal(result.status, "lease_lost");
  assert.equal(completeCalled, false);
});


test("worker releases its lease and stops inference when shutdown is requested", async () => {
  const shutdown = new AbortController();
  let completeCalled = false;
  let failCode = null;
  let markInferenceStarted;
  const inferenceStarted = new Promise((resolve) => { markInferenceStarted = resolve; });
  const claim = {
    task: { id: "task-12345678", title: "Shutdown task", input: { instructions: "Do it" } },
    leaseToken: "outbound:node-01:lease",
    agent: { id: "agent-1", name: "Test Agent", role: "helper", description: "Testing" },
    checkpoint: null,
  };
  const client = {
    async claim() { return claim; },
    async infer(_messages, signal) {
      markInferenceStarted();
      return new Promise((resolve, reject) => {
        const abort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
    async fail(_claim, code) { failCode = code; return { status: "retry_scheduled" }; },
    async complete() { completeCalled = true; },
  };
  const running = runOnce(client, { signal: shutdown.signal, heartbeatIntervalMs: 60000 });
  await inferenceStarted;
  shutdown.abort();
  const result = await running;
  assert.equal(result.status, "stopped");
  assert.equal(failCode, "WORKER_SHUTDOWN");
  assert.equal(completeCalled, false);
});


test("worker polling loop exits promptly when shutdown interrupts an idle poll", async () => {
  const shutdown = new AbortController();
  let claims = 0;
  let markClaimed;
  const firstClaim = new Promise((resolve) => { markClaimed = resolve; });
  const client = {
    async claim() {
      claims += 1;
      markClaimed();
      return null;
    },
  };
  const startedAt = Date.now();
  const running = runLoop(client, { signal: shutdown.signal, pollIntervalMs: 30000 });
  await firstClaim;
  await new Promise((resolve) => setTimeout(resolve, 20));
  shutdown.abort();
  await running;
  assert.equal(claims, 1, "shutdown during an idle poll must prevent another claim");
  assert.ok(Date.now() - startedAt < 1000, "shutdown must interrupt the polling delay promptly");
});
