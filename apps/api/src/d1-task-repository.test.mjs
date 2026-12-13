import assert from "node:assert/strict";
import { test } from "node:test";
import { D1TaskStore } from "../.test-dist/task-store.js";

function createFakeD1({ taskRows = [], eventRows = [], taskExists = true, batchChanges = 1, runChanges = 1 } = {}) {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async all() {
          return { results: sql.includes("FROM task_events") ? eventRows : taskRows };
        },
        async first() {
          if (sql.includes("FROM tasks WHERE id = ? AND workspace_id = ?")) {
            return taskExists ? { id: "task-1" } : null;
          }
          return null;
        },
        async run() {
          return { success: true, meta: { changes: runChanges } };
        },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map((_, index) => ({
        success: true,
        meta: { changes: index === 0 ? batchChanges : 1 },
      }));
    },
  };
  return { db, prepared, batches };
}

test("lists tasks only within the requested workspace and maps row fields", async () => {
  const fake = createFakeD1({ taskRows: [{
    id: "task-1", agent_id: "agent-1", title: "Run", status: "queued", priority: 2,
    attempt_count: 1, max_attempts: 3, last_error: null, parent_task_id: null,
    delegated_by_agent_id: null, delegation_depth: 0, schedule_id: null,
    created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z",
  }] });
  const result = await new D1TaskStore(fake.db).listForWorkspace("workspace-1");
  assert.deepEqual(result[0], {
    id: "task-1", agentId: "agent-1", title: "Run", status: "queued", priority: 2,
    attemptCount: 1, maxAttempts: 3, lastError: null, parentTaskId: null,
    delegatedByAgentId: null, delegationDepth: 0, scheduleId: null,
    createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z",
  });
  assert.deepEqual(fake.prepared[0].values, ["workspace-1"]);
  assert.match(fake.prepared[0].sql, /WHERE workspace_id = \?/);
});

test("creates tasks only when the optional agent belongs to the workspace and audits atomically", async () => {
  const fake = createFakeD1();
  const result = await new D1TaskStore(fake.db).createForWorkspace({
    id: "task-1", workspaceId: "workspace-1", agentId: "agent-1",
    title: "Run", inputJson: "{}", priority: 3, actorId: "user-1",
  });
  assert.deepEqual(result, {
    id: "task-1", title: "Run", agentId: "agent-1",
    status: "queued", priority: 3, attemptCount: 0, maxAttempts: 3,
  });
  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].length, 2);
  assert.match(fake.batches[0][0].sql, /EXISTS \(SELECT 1 FROM agents WHERE id = \? AND workspace_id = \? AND status = 'active'\)/);
  assert.deepEqual(fake.batches[0][0].values, [
    "task-1", "workspace-1", "agent-1", "Run", "{}", 3, "agent-1", "agent-1", "workspace-1",
  ]);
  assert.equal(fake.batches[0][1].values[1], "workspace-1");
  assert.equal(fake.batches[0][1].values[2], "task-1");
  assert.equal(fake.batches[0][1].values[3], "user-1");
  assert.equal(fake.batches[0][1].values[4], "task.created");
});

test("returns null and writes no task event when the agent is not in the workspace", async () => {
  const fake = createFakeD1({ batchChanges: 0 });
  assert.equal(await new D1TaskStore(fake.db).createForWorkspace({
    id: "task-1", workspaceId: "workspace-1", agentId: "foreign-agent",
    title: "Run", inputJson: "{}", priority: 3, actorId: "user-1",
  }), null);
  assert.equal(fake.batches.length, 1);
});

test("returns null for events when the task is outside the workspace", async () => {
  const fake = createFakeD1({ taskExists: false });
  assert.equal(await new D1TaskStore(fake.db).listEventsForTask("workspace-1", "foreign-task"), null);
  assert.equal(fake.prepared.length, 1);
});

test("lists events only after confirming task ownership", async () => {
  const fake = createFakeD1({ eventRows: [{
    id: "event-1", event_type: "task.created", payload_json: "{}", created_at: "2026-12-01T10:00:00Z",
  }] });
  const result = await new D1TaskStore(fake.db).listEventsForTask("workspace-1", "task-1");
  assert.deepEqual(result, [{
    id: "event-1", eventType: "task.created", payloadJson: "{}", createdAt: "2026-12-01T10:00:00Z",
  }]);
  assert.deepEqual(fake.prepared[0].values, ["task-1", "workspace-1"]);
  assert.deepEqual(fake.prepared[1].values, ["workspace-1", "task-1"]);
});

test("cancels only queued tasks and records the actor event", async () => {
  const fake = createFakeD1();
  assert.equal(await new D1TaskStore(fake.db).cancel("workspace-1", "task-1", "user-1"), true);
  assert.deepEqual(fake.prepared[0].values, ["task-1", "workspace-1"]);
  assert.equal(fake.prepared[1].values[3], "user-1");
  assert.equal(fake.prepared[1].values[4], "task.cancelled");
  assert.equal(fake.prepared[1].values[5], "{}");
});

test("retries only failed tasks and records the actor event", async () => {
  const fake = createFakeD1();
  assert.equal(await new D1TaskStore(fake.db).retry("workspace-1", "task-1", "user-1"), true);
  assert.match(fake.prepared[0].sql, /status = 'queued'/);
  assert.match(fake.prepared[0].sql, /status = 'failed'/);
  assert.deepEqual(fake.prepared[0].values, ["task-1", "workspace-1"]);
  assert.equal(fake.prepared[1].values[3], "user-1");
  assert.equal(fake.prepared[1].values[4], "task.retried");
});

test("does not append lifecycle events when cancel/retry state transitions fail", async () => {
  const fake = createFakeD1({ runChanges: 0 });
  const repository = new D1TaskStore(fake.db);
  assert.equal(await repository.cancel("workspace-1", "task-1", "user-1"), false);
  assert.equal(await repository.retry("workspace-1", "task-2", "user-1"), false);
  assert.equal(fake.prepared.length, 2);
});
