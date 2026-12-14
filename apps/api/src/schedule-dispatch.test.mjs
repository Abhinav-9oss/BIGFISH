import assert from "node:assert/strict";
import { test } from "node:test";
import { enqueueDueSchedules } from "../.test-dist/schedule-dispatch.js";

function fakeD1(dueRows = [], inserted = 1) {
  const prepared = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async all() { return { results: dueRows }; },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      return statements.map((_, index) => ({
        success: true,
        meta: { changes: index === 1 ? inserted : 1 },
      }));
    },
  };
  return { db, prepared };
}

test("local schedule dispatcher scopes due schedule discovery to the caller workspace", async () => {
  const fake = fakeD1();
  await enqueueDueSchedules(fake.db, "workspace-local");
  const query = fake.prepared[0];
  assert.match(query.sql, /s\.workspace_id=\?/);
  assert.match(query.sql, /allowScheduling/);
  assert.deepEqual(query.values, ["workspace-local"]);
});

test("local schedule dispatcher materializes due tasks through a conditional batch", async () => {
  const fake = fakeD1([{
    id: "schedule-1",
    workspace_id: "workspace-local",
    agent_id: "agent-1",
    title: "Daily check",
    input_json: JSON.stringify({ instructions: "Review the queue" }),
    interval_minutes: 60,
    next_run_at: "2026-12-14 10:00:00",
  }]);
  const count = await enqueueDueSchedules(fake.db, "workspace-local");
  assert.equal(count, 1);
  assert.equal(fake.prepared.length, 4);
  assert.match(fake.prepared[1].sql, /WHERE id=\? AND status='active' AND next_run_at=\?/);
  assert.match(fake.prepared[2].sql, /WHERE EXISTS \(SELECT 1 FROM agent_schedules/);
  assert.match(fake.prepared[3].sql, /WHERE EXISTS \(SELECT 1 FROM tasks/);
  assert.equal(fake.prepared[2].values[1], "workspace-local");
});

test("local schedule dispatcher reports no creation when conditional task insert loses a race", async () => {
  const fake = fakeD1([{
    id: "schedule-2",
    workspace_id: "workspace-local",
    agent_id: "agent-2",
    title: "One-time due run",
    input_json: "{}",
    interval_minutes: 15,
    next_run_at: "2026-12-14 10:00:00",
  }], 0);
  assert.equal(await enqueueDueSchedules(fake.db, "workspace-local"), 0);
});
