import assert from "node:assert/strict";
import { test } from "node:test";
import { D1IdempotencyStore, D1OutboxStore } from "../.test-dist/reliability-store.js";

function fakeD1({ firstRow = null, allRows = [], runChanges = 1, batchChanges = [0, 1] } = {}) {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() { return firstRow; },
        async all() { return { results: allRows }; },
        async run() { return { success: true, meta: { changes: runChanges } }; },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map((_, index) => ({ success: true, meta: { changes: batchChanges[index] ?? 0 } }));
    },
  };
  return { db, prepared, batches };
}

const hash = "a".repeat(64);

test("starts an idempotency key after atomically removing its expired predecessor", async () => {
  const fake = fakeD1();
  const result = await new D1IdempotencyStore(fake.db).begin({
    id: "idem-1", workspaceId: "workspace-1", key: "request-1",
    requestHash: hash, expiresAt: "2099-01-01T00:00:00.000Z",
  });
  assert.deepEqual(result, { status: "started" });
  assert.equal(fake.batches.length, 1);
  assert.match(fake.batches[0][0].sql, /expires_at<=/);
  assert.match(fake.batches[0][1].sql, /INSERT OR IGNORE/);
  assert.deepEqual(fake.batches[0][1].values, ["idem-1", "workspace-1", "request-1", hash, "2099-01-01T00:00:00.000Z"]);
});

test("rejects malformed or already-expired idempotency requests before writes", async () => {
  const fake = fakeD1();
  await assert.rejects(new D1IdempotencyStore(fake.db).begin({
    id: "idem-1", workspaceId: "workspace-1", key: "request-1",
    requestHash: "bad", expiresAt: "2099-01-01T00:00:00.000Z",
  }), /INVALID_IDEMPOTENCY_REQUEST/);
  await assert.rejects(new D1IdempotencyStore(fake.db).begin({
    id: "idem-1", workspaceId: "workspace-1", key: "   ",
    requestHash: hash, expiresAt: "2099-01-01T00:00:00.000Z",
  }), /INVALID_IDEMPOTENCY_REQUEST/);
  await assert.rejects(new D1IdempotencyStore(fake.db).begin({
    id: "idem-1", workspaceId: "workspace-1", key: "request-1",
    requestHash: hash, expiresAt: "2000-01-01T00:00:00.000Z",
  }), /INVALID_IDEMPOTENCY_REQUEST/);
  assert.equal(fake.batches.length, 0);
});

test("returns a replay for a matching completed request and rejects a different payload hash", async () => {
  const completed = fakeD1({
    batchChanges: [0, 0],
    firstRow: { request_hash: hash, response_json: JSON.stringify({ ok: true }), status: "completed" },
  });
  assert.deepEqual(await new D1IdempotencyStore(completed.db).begin({
    id: "new-id", workspaceId: "workspace-1", key: "request-1",
    requestHash: hash, expiresAt: "2099-01-01T00:00:00.000Z",
  }), { status: "replay", responseJson: '{"ok":true}' });
  const conflict = fakeD1({
    batchChanges: [0, 0],
    firstRow: { request_hash: "b".repeat(64), response_json: null, status: "pending" },
  });
  assert.deepEqual(await new D1IdempotencyStore(conflict.db).begin({
    id: "new-id", workspaceId: "workspace-1", key: "request-1",
    requestHash: hash, expiresAt: "2099-01-01T00:00:00.000Z",
  }), { status: "key_conflict" });
});

test("reports in-progress and failed idempotency records", async () => {
  for (const [status, expected] of [["pending", "in_progress"], ["failed", "failed"]]) {
    const fake = fakeD1({ batchChanges: [0, 0], firstRow: { request_hash: hash, response_json: null, status } });
    assert.deepEqual(await new D1IdempotencyStore(fake.db).begin({
      id: "new-id", workspaceId: "workspace-1", key: "request-1",
      requestHash: hash, expiresAt: "2099-01-01T00:00:00.000Z",
    }), { status: expected });
  }
});

test("completes and fails only a matching pending idempotency record", async () => {
  const fake = fakeD1();
  const store = new D1IdempotencyStore(fake.db);
  assert.equal(await store.complete("workspace-1", "request-1", hash, '{"ok":true}'), true);
  assert.deepEqual(fake.prepared[0].values, ['{"ok":true}', "workspace-1", "request-1", hash]);
  assert.match(fake.prepared[0].sql, /status='pending'/);
  assert.equal(await store.fail("workspace-1", "request-1", hash), true);
  assert.match(fake.prepared[1].sql, /status='pending'/);
});

test("rejects invalid stored responses and expires idempotency records", async () => {
  const fake = fakeD1({ runChanges: 4 });
  const store = new D1IdempotencyStore(fake.db);
  await assert.rejects(store.complete("workspace-1", "request-1", hash, "not-json"), /INVALID_IDEMPOTENCY_RESPONSE/);
  await assert.rejects(store.complete("workspace-1", "request-1", hash, JSON.stringify({ access_token: "secret" })), /INVALID_IDEMPOTENCY_RESPONSE/);
  await assert.rejects(store.complete("workspace-1", "request-1", hash, JSON.stringify({ message: "Authorization: Bearer abcdef123456" })), /INVALID_IDEMPOTENCY_RESPONSE/);
  assert.equal(await store.expire(), 4);
  assert.match(fake.prepared[0].sql, /expires_at<=/);
});

test("appends only valid bounded versioned outbox events", async () => {
  const fake = fakeD1();
  const event = {
    id: "event-1", workspaceId: "workspace-1", eventType: "task.created",
    eventVersion: 1, aggregateType: "task", aggregateId: "task-1", payloadJson: '{"taskId":"task-1"}',
  };
  assert.equal(await new D1OutboxStore(fake.db).append(event), true);
  assert.deepEqual(fake.prepared[0].values, [
    "event-1", "workspace-1", "task.created", 1, "task", "task-1", '{"taskId":"task-1"}',
  ]);
  const invalid = fakeD1();
  await assert.rejects(new D1OutboxStore(invalid.db).append({ ...event, eventVersion: 0 }), /INVALID_OUTBOX_EVENT/);
  await assert.rejects(new D1OutboxStore(invalid.db).append({
    ...event, payloadJson: JSON.stringify({ nested: { sessionToken: "Bearer secret" } }),
  }), /INVALID_OUTBOX_EVENT/);
  await assert.rejects(new D1OutboxStore(invalid.db).append({
    ...event, payloadJson: JSON.stringify({ message: "api_key=secretvalue" }),
  }), /INVALID_OUTBOX_EVENT/);
  assert.equal(invalid.prepared.length, 0);
});

test("claims ready outbox events with bounded leases and returns the opaque claim token", async () => {
  const fake = fakeD1({ allRows: [{
    id: "event-1", workspace_id: "workspace-1", event_type: "task.created",
    event_version: 1, aggregate_type: "task", aggregate_id: "task-1",
    payload_json: '{"taskId":"task-1"}', attempt_count: 1, claim_token: "worker-1:token",
  }] });
  const result = await new D1OutboxStore(fake.db).claimReady("worker-1", 10, 90);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0], {
    id: "event-1", workspaceId: "workspace-1", eventType: "task.created",
    eventVersion: 1, aggregateType: "task", aggregateId: "task-1",
    payloadJson: '{"taskId":"task-1"}', attemptCount: 1, claimToken: "worker-1:token",
  });
  assert.match(fake.prepared[0].sql, /claimed_until<=datetime\('now'\)/);
  assert.match(fake.prepared[0].sql, /attempt_count=attempt_count\+1/);
  assert.deepEqual(fake.prepared[0].values.slice(1), [90, 10]);
});

test("publishes only with the active outbox claim token", async () => {
  const fake = fakeD1({ runChanges: 0 });
  assert.equal(await new D1OutboxStore(fake.db).markPublished("event-1", "stale-token"), false);
  assert.match(fake.prepared[0].sql, /claim_token=\?/);
  assert.ok(fake.prepared[0].sql.includes("claimed_until>datetime('now')"));
});

test("schedules retries and dead-letters after the configured attempt ceiling", async () => {
  const retryFake = fakeD1({ firstRow: { attempt_count: 1 }, runChanges: 1 });
  assert.equal(await new D1OutboxStore(retryFake.db).retry("event-1", "token", "network timeout", 30, 5), "retry_scheduled");
  assert.ok(retryFake.prepared[0].sql.includes("claimed_until>datetime('now')"));
  assert.match(retryFake.prepared[1].sql, /next_attempt_at=CASE/);
  assert.ok(retryFake.prepared[1].sql.includes("claimed_until>datetime('now')"));
  assert.equal(retryFake.prepared[1].values[3], "network_timeout");

  const deadFake = fakeD1({ firstRow: { attempt_count: 5 }, runChanges: 1 });
  assert.equal(await new D1OutboxStore(deadFake.db).retry("event-1", "token", "exhausted", 30, 5), "dead_lettered");
});

test("does not mutate an outbox event after its claim has been lost", async () => {
  const fake = fakeD1({ firstRow: null });
  assert.equal(await new D1OutboxStore(fake.db).retry("event-1", "expired-token", "timeout", 30, 5), "lease_lost");
  assert.equal(fake.prepared.length, 1);
});
