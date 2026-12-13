import assert from "node:assert/strict";
import { test } from "node:test";
import { D1IntelligenceRequestRepository } from "../.test-dist/intelligence-request-store.js";

function fakeD1({ batchChanges = [1, 1, 1], firstRow = null } = {}) {
  const calls = [];
  const db = {
    prepare(sql) {
      const statement = { sql, values: [] };
      statement.bind = (...values) => { statement.values = values; return statement; };
      statement.first = async () => { calls.push(["first", statement.sql, statement.values]); return firstRow; };
      return statement;
    },
    async batch(statements) {
      calls.push(["batch", statements]);
      return statements.map((_, index) => ({ meta: { changes: batchChanges[index] ?? 0 } }));
    },
  };
  return { db, calls };
}

const input = {
  id: "task-1", workspaceId: "workspace-1", agentId: "agent-1", actorId: "user-1",
  title: "Intelligence chat request", instructions: "USER: Hello", taskType: "chat",
};
const idem = { key: "request-1", requestHash: "a".repeat(64), responseJson: JSON.stringify({ status: 202, body: { taskId: "task-1" } }) };

test("creates task, audit event and outbox event in one batch without idempotency", async () => {
  const fake = fakeD1();
  const result = await new D1IntelligenceRequestRepository(fake.db).createForWorkspace(input);
  assert.deepEqual(result, { status: "created" });
  const statements = fake.calls[0][1];
  assert.equal(statements.length, 3);
  assert.match(statements[0].sql, /INSERT INTO tasks/);
  assert.match(statements[0].sql, /status='active'/);
  assert.match(statements[1].sql, /INSERT INTO task_events/);
  assert.match(statements[2].sql, /INSERT INTO outbox_events/);
  assert.deepEqual(statements[0].values.slice(0, 3), ["task-1", "workspace-1", "agent-1"]);
});

test("completes idempotency only after task, audit and outbox rows exist", async () => {
  const fake = fakeD1({ batchChanges: [1, 1, 1, 1] });
  const result = await new D1IntelligenceRequestRepository(fake.db).createForWorkspace({ ...input, idempotency: idem });
  assert.deepEqual(result, { status: "created" });
  const statements = fake.calls[0][1];
  assert.equal(statements.length, 4);
  assert.match(statements[0].sql, /status='pending'/);
  assert.match(statements[0].sql, /expires_at>/);
  assert.match(statements[3].sql, /status='completed'/);
  assert.match(statements[3].sql, /FROM task_events/);
  assert.match(statements[3].sql, /FROM outbox_events/);
  assert.deepEqual(statements[3].values.slice(0, 4), [idem.responseJson, "workspace-1", "request-1", "a".repeat(64)]);
});

test("rejects an inactive or missing agent without creating a task", async () => {
  const fake = fakeD1({ batchChanges: [0, 0, 0] });
  assert.deepEqual(await new D1IntelligenceRequestRepository(fake.db).createForWorkspace(input), { status: "agent_not_found" });
});

test("distinguishes a missing idempotency record from an inactive agent", async () => {
  const active = fakeD1({ batchChanges: [0, 0, 0, 0], firstRow: { id: "agent-1" } });
  assert.deepEqual(await new D1IntelligenceRequestRepository(active.db).createForWorkspace({ ...input, idempotency: idem }), {
    status: "idempotency_record_unavailable",
  });
  const inactive = fakeD1({ batchChanges: [0, 0, 0, 0], firstRow: null });
  assert.deepEqual(await new D1IntelligenceRequestRepository(inactive.db).createForWorkspace({ ...input, idempotency: idem }), {
    status: "agent_not_found",
  });
});

test("rejects partial transaction results and malformed inputs", async () => {
  const partial = fakeD1({ batchChanges: [1, 1, 0] });
  await assert.rejects(new D1IntelligenceRequestRepository(partial.db).createForWorkspace(input), /INTELLIGENCE_REQUEST_TRANSACTION_INCOMPLETE/);
  const invalid = fakeD1();
  await assert.rejects(new D1IntelligenceRequestRepository(invalid.db).createForWorkspace({ ...input, taskType: "unknown" }), /INVALID_INTELLIGENCE_REQUEST/);
  await assert.rejects(new D1IntelligenceRequestRepository(invalid.db).createForWorkspace({
    ...input, idempotency: { ...idem, responseJson: JSON.stringify({ status: 202, body: { access_token: "must-not-persist" } }) },
  }), /INVALID_IDEMPOTENCY_REQUEST/);
  await assert.rejects(new D1IntelligenceRequestRepository(invalid.db).createForWorkspace({
    ...input, idempotency: { ...idem, responseJson: JSON.stringify({ status: 202, body: { message: "api_key=secretvalue" } }) },
  }), /INVALID_IDEMPOTENCY_REQUEST/);
  assert.equal(invalid.calls.length, 0);
});

test("reads request status only inside the requested workspace", async () => {
  const row = {
    id: "task-1", status: "queued", result_json: null, last_error: null,
    created_at: "2026-12-13T10:00:00Z", updated_at: "2026-12-13T10:00:00Z",
  };
  const fake = {
    prepare(sql) {
      const statement = { sql, values: [] };
      statement.bind = (...values) => { statement.values = values; return statement; };
      statement.first = async () => { assert.match(statement.sql, /WHERE id=\? AND workspace_id=\?/); assert.deepEqual(statement.values, ["task-1", "workspace-1"]); return row; };
      return statement;
    },
  };
  assert.deepEqual(await new D1IntelligenceRequestRepository(fake).getForWorkspace("workspace-1", "task-1"), {
    id: "task-1", status: "queued", resultJson: null, lastError: null,
    createdAt: "2026-12-13T10:00:00Z", updatedAt: "2026-12-13T10:00:00Z",
  });
});
