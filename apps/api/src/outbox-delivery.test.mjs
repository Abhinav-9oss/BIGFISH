import assert from "node:assert/strict";
import { test } from "node:test";
import { drainOutbox, ServiceBindingOutboxSink } from "../.test-dist/outbox-delivery.js";

const event = {
  id: "event-1", workspaceId: "workspace-1", eventType: "intelligence.request_queued",
  eventVersion: 1, aggregateType: "task", aggregateId: "task-1",
  payloadJson: JSON.stringify({ taskId: "task-1", agentId: "agent-1", taskType: "chat" }),
  attemptCount: 1, claimToken: "worker:lease-1",
};

function fakeStore(events = [event], outcomes = {}) {
  const calls = [];
  return {
    calls,
    async claimReady(workerId, limit, leaseSeconds) {
      calls.push(["claimReady", workerId, limit, leaseSeconds]);
      return events;
    },
    async markPublished(id, token) {
      calls.push(["markPublished", id, token]);
      return outcomes.markPublished ?? true;
    },
    async retry(id, token, code, delay, max) {
      calls.push(["retry", id, token, code, delay, max]);
      return outcomes.retry ?? "retry_scheduled";
    },
  };
}

test("drains supported events and acknowledges only after sink delivery", async () => {
  const store = fakeStore();
  const delivered = [];
  const result = await drainOutbox(store, { async deliver(item) { delivered.push(item.id); } }, "worker-1", 10);
  assert.deepEqual(result, { claimed: 1, published: 1, retryScheduled: 0, deadLettered: 0, leaseLost: 0 });
  assert.deepEqual(delivered, ["event-1"]);
  assert.deepEqual(store.calls[0], ["claimReady", "worker-1", 10, 45]);
  assert.deepEqual(store.calls[1], ["markPublished", "event-1", "worker:lease-1"]);
});

test("retries sink failures with bounded exponential delay and safe error codes", async () => {
  const store = fakeStore([{ ...event, attemptCount: 3 }]);
  const result = await drainOutbox(store, { async deliver() { throw new Error("OUTBOX_SINK_HTTP_503"); } }, "worker-1");
  assert.equal(result.retryScheduled, 1);
  assert.deepEqual(store.calls[1], ["retry", "event-1", "worker:lease-1", "OUTBOX_SINK_HTTP_503", 60, 8]);
});

test("dead-letters unsupported event types rather than forwarding them", async () => {
  const store = fakeStore([{ ...event, eventType: "unknown.private.event" }], { retry: "dead_lettered" });
  let delivered = false;
  const result = await drainOutbox(store, { async deliver() { delivered = true; } }, "worker-1");
  assert.equal(delivered, false);
  assert.equal(result.deadLettered, 1);
  assert.equal(store.calls[1][3], "OUTBOX_EVENT_UNSUPPORTED");
});

test("treats a stale acknowledgement as a lost lease after delivery", async () => {
  const store = fakeStore([event], { markPublished: false });
  const result = await drainOutbox(store, { async deliver() {} }, "worker-1");
  assert.equal(result.leaseLost, 1);
  assert.equal(store.calls.length, 2);
});

test("service-binding sink sends an authenticated event envelope with stable deduplication key", async () => {
  let captured;
  const sink = new ServiceBindingOutboxSink({
    async fetch(url, init) {
      captured = { url: String(url), init };
      return new Response(null, { status: 202 });
    },
  }, "s".repeat(32));
  await sink.deliver(event);
  assert.equal(captured.url, "https://bigfish-outbox.internal/v1/events");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.headers.Authorization, "Bearer " + "s".repeat(32));
  assert.equal(captured.init.headers["Idempotency-Key"], "event-1");
  assert.equal(JSON.parse(captured.init.body).payload.taskId, "task-1");
});

test("service-binding sink rejects short secrets and non-success responses", async () => {
  assert.throws(() => new ServiceBindingOutboxSink({ async fetch() { return new Response(); } }, "short"), /OUTBOX_DELIVERY_SECRET_INVALID/);
  const sink = new ServiceBindingOutboxSink({
    async fetch() { return new Response(null, { status: 503 }); },
  }, "s".repeat(32));
  await assert.rejects(sink.deliver(event), /OUTBOX_SINK_HTTP_503/);
});
