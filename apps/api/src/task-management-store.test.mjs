import assert from "node:assert/strict";
import { test } from "node:test";
import { D1TaskStore } from "../.test-dist/task-store.js";

function createFakeD1({
  taskRows = [],
  taskDetail = null,
  eventRows = [],
  batchChanges = [1, 1],
} = {}) {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async all() {
          if (sql.includes("FROM task_events")) return { results: eventRows };
          if (sql.includes("FROM tasks") && sql.includes("ORDER BY created_at DESC")) return { results: taskRows };
          return { results: [] };
        },
        async first() {
          if (sql.includes("SELECT id,status,result_json,last_error,created_at,updated_at FROM tasks")) return taskDetail;
          return null;
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map((_, index) => ({
        success: true,
        meta: { changes: Array.isArray(batchChanges) ? (batchChanges[index] ?? 1) : batchChanges },
      }));
    },
  };
  return { db, prepared, batches };
}

test("lists tasks only within the requested workspace and maps persistence fields", async () => {
  const fake = createFakeD1({ taskRows: [{
    id: "task-1", agent_id: "agent-1", title: "Research", status: "queued", priority: 2,
    attempt_count: 1, max_attempts: 3, last_error: null, parent_task_id: null,
    delegated_by_agent_id: null, delegation_depth: 0, schedule_id: null,
    created_at: "2026-12-14T10:00:00Z", updated_at: "2026-12-14T10:01:00Z",
  }] });
  const result = await new D1TaskStore(fake.db).listForWorkspace("workspace-1");
  assert.deepEqual(result, [{
    id: "task-1", agentId: "agent-1", title: "Research", status: "queued", priority: 2,
    attemptCount: 1, maxAttempts: 3, lastError: null, parentTaskId: null,
    delegatedByAgentId: null, delegationDepth: 0, scheduleId: null,
    createdAt: "2026-12-14T10:00:00Z", updatedAt: "2026-12-14T10:01:00Z",
  }]);
  assert.deepEqual(fake.prepared[0].values, ["workspace-1"]);
  assert.match(fake.prepared[0].sql, /WHERE workspace_id = \?/);
});

test("gets task details with both task and workspace predicates", async () => {
  const fake = createFakeD1({ taskDetail: {
    id: "task-1", status: "succeeded", result_json: "{\"ok\":true}", last_error: null,
    created_at: "2026-12-14T10:00:00Z", updated_at: "2026-12-14T10:02:00Z",
  } });
  const result = await new D1TaskStore(fake.db).getForWorkspace("workspace-1", "task-1");
  assert.deepEqual(result, {
    id: "task-1", status: "succeeded", resultJson: "{\"ok\":true}", lastError: null,
    createdAt: "2026-12-14T10:00:00Z", updatedAt: "2026-12-14T10:02:00Z",
  });
  assert.deepEqual(fake.prepared[0].values, ["task-1", "workspace-1"]);
});

test("lists events only after confirming the task belongs to the workspace", async () => {
  const fake = createFakeD1({
    taskDetail: { id: "task-1", status: "queued", result_json: null, last_error: null, created_at: "a", updated_at: "b" },
    eventRows: [{ id: "event-1", event_type: "task.created", payload_json: "{}", created_at: "2026-12-14T10:00:00Z" }],
  });
  const result = await new D1TaskStore(fake.db).listEvents("workspace-1", "task-1");
  assert.deepEqual(result, [{ id: "event-1", eventType: "task.created", payloadJson: "{}", createdAt: "2026-12-14T10:00:00Z" }]);
  assert.deepEqual(fake.prepared[0].values, ["task-1", "workspace-1"]);
  assert.deepEqual(fake.prepared[1].values, ["workspace-1", "task-1"]);
});

test("does not reveal task events for a task outside the workspace", async () => {
  const fake = createFakeD1({ taskDetail: null, eventRows: [{ id: "foreign-event" }] });
  assert.equal(await new D1TaskStore(fake.db).listEvents("workspace-1", "foreign-task"), null);
  assert.equal(fake.prepared.length, 1);
});

test("creates a task and its event atomically using bound values", async () => {
  const fake = createFakeD1();
  const result = await new D1TaskStore(fake.db).createForWorkspace({
    id: "task-1", workspaceId: "workspace-1", agentId: "agent-1",
    title: "Research ' OR 1=1 --", inputJson: "{\"instructions\":\"hello\"}",
    priority: 3, actorId: "member-1", eventType: "task.created",
    eventPayloadJson: "{\"priority\":3}", agentMustBeActive: false,
  });
  assert.deepEqual(result, {
    id: "task-1", title: "Research ' OR 1=1 --", agentId: "agent-1",
    status: "queued", priority: 3, attemptCount: 0, maxAttempts: 3,
  });
  assert.equal(fake.batches.length, 1);
  assert.match(fake.batches[0][0].sql, /EXISTS/);
  assert.match(fake.batches[0][1].sql, /changes\(\) = 1/);
  assert.equal(fake.batches[0][0].sql.includes("Research ' OR 1=1 --"), false);
  assert.equal(fake.batches[0][0].sql.includes("{\"instructions\":\"hello\"}"), false);
  assert.deepEqual(fake.batches[0][0].values.slice(0, 6), [
    "task-1", "workspace-1", "agent-1", "Research ' OR 1=1 --", "{\"instructions\":\"hello\"}", 3,
  ]);
  assert.equal(fake.batches[0][1].values[4], "task.created");
});

test("requires active workspace membership for intelligence task creation", async () => {
  const fake = createFakeD1({ batchChanges: [0, 0] });
  const result = await new D1TaskStore(fake.db).createForWorkspace({
    id: "task-2", workspaceId: "workspace-1", agentId: "agent-2",
    title: "Intelligence chat request", inputJson: "{}", priority: 3,
    actorId: "member-1", eventType: "intelligence.request_queued",
    eventPayloadJson: "{}", agentMustBeActive: true,
  });
  assert.equal(result, null);
  assert.match(fake.batches[0][0].sql, /status = 'active'/);
});

test("cancels a queued task and records its event in one batch", async () => {
  const fake = createFakeD1();
  assert.equal(await new D1TaskStore(fake.db).cancel("workspace-1", "task-1", "member-1"), true);
  assert.equal(fake.batches.length, 1);
  assert.match(fake.batches[0][0].sql, /status = 'queued'/);
  assert.match(fake.batches[0][1].sql, /changes\(\) = 1/);
  assert.equal(fake.batches[0][1].values[4], "task.cancelled");
});

test("does not create a cancellation event when the task state transition loses a race", async () => {
  const fake = createFakeD1({ batchChanges: [0, 0] });
  assert.equal(await new D1TaskStore(fake.db).cancel("workspace-1", "task-1", "member-1"), false);
  assert.equal(fake.batches.length, 1);
});

test("retries a failed task and records its event in one batch", async () => {
  const fake = createFakeD1();
  assert.equal(await new D1TaskStore(fake.db).retry("workspace-1", "task-1", "member-1"), true);
  assert.equal(fake.batches.length, 1);
  assert.match(fake.batches[0][0].sql, /status = 'failed'/);
  assert.match(fake.batches[0][1].sql, /changes\(\) = 1/);
  assert.equal(fake.batches[0][1].values[4], "task.retried");
});
