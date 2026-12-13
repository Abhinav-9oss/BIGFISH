import assert from "node:assert/strict";
import { test } from "node:test";
import { D1TaskStore } from "../.test-dist/task-store.js";

function fakeD1(insertChanges = 1) {
  const prepared = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql, values: [],
        bind(...values) { this.values = values; return this; },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      return statements.map((_, index) => ({ success: true, meta: { changes: index === 0 ? insertChanges : insertChanges } }));
    },
  };
  return { db, prepared };
}

test("task creation requires its assigned agent to be active in the same workspace", async () => {
  const fake = fakeD1(1);
  const created = await new D1TaskStore(fake.db).createForWorkspace({
    id: "task-1", workspaceId: "workspace-1", agentId: "agent-1",
    title: "Run research", inputJson: "{}", priority: 2, actorId: "owner-1",
  });
  assert.equal(created?.id, "task-1");
  assert.match(fake.prepared[0].sql, /workspace_id = \? AND status = 'active'/);
  assert.deepEqual(fake.prepared[0].values.slice(-3), ["agent-1", "agent-1", "workspace-1"]);
});

test("task creation rejects a paused or missing assigned agent", async () => {
  const fake = fakeD1(0);
  const created = await new D1TaskStore(fake.db).createForWorkspace({
    id: "task-1", workspaceId: "workspace-1", agentId: "agent-1",
    title: "Run research", inputJson: "{}", priority: 2, actorId: "owner-1",
  });
  assert.equal(created, null);
});
