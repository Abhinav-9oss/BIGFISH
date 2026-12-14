import assert from "node:assert/strict";
import { test } from "node:test";
import { enqueueDueSchedules } from "../.test-dist/schedule-dispatch.js";

function fakeD1(dueRows = []) {
  const prepared = [];
  const schedules = new Map(dueRows.map((row) => [row.id, {
    ...row,
    status: "active",
    last_run_at: null,
  }]));
  const tasks = new Set();
  const events = new Set();
  let batchTail = Promise.resolve();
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
    batch(statements) {
      const run = batchTail.then(() => {
        const [update, insertTask, insertEvent] = statements;
        const [marker, scheduleId, workspaceId, expectedNextRunAt] = update.values;
        const schedule = schedules.get(scheduleId);
        let updated = 0;
        if (schedule?.workspace_id === workspaceId && schedule?.status === "active" && schedule.next_run_at === expectedNextRunAt) {
          schedule.last_run_at = marker;
          schedule.next_run_at = "2026-12-14 11:00:00";
          updated = 1;
        }
        const [taskId, taskWorkspaceId, , , , , insertScheduleId, insertWorkspaceId, insertMarker] = insertTask.values;
        let inserted = 0;
        if (updated === 1 && schedule?.workspace_id === taskWorkspaceId && schedule?.status === "active" && schedule.last_run_at === insertMarker && insertScheduleId === scheduleId && insertWorkspaceId === schedule.workspace_id && !tasks.has(taskId)) {
          tasks.add(taskId);
          inserted = 1;
        }
        const [eventId, eventWorkspaceId, eventTaskId, , , , taskWorkspaceIdForEvent] = insertEvent.values;
        let eventInserted = 0;
        if (tasks.has(eventTaskId) && eventWorkspaceId === taskWorkspaceIdForEvent && !events.has(eventId)) {
          events.add(eventId);
          eventInserted = 1;
        }
        return [
          { success: true, meta: { changes: updated } },
          { success: true, meta: { changes: inserted } },
          { success: true, meta: { changes: eventInserted } },
        ];
      });
      batchTail = run.then(() => undefined);
      return run;
    },
  };
  return { db, prepared, tasks, events, schedules };
}

const dueSchedule = (id = "schedule-1") => ({
  id,
  workspace_id: "workspace-local",
  agent_id: "agent-1",
  title: "Daily check",
  input_json: JSON.stringify({ instructions: "Review the queue" }),
  interval_minutes: 60,
  next_run_at: "2026-12-14 10:00:00",
});

test("local schedule dispatcher scopes due schedule discovery to the caller workspace", async () => {
  const fake = fakeD1();
  await enqueueDueSchedules(fake.db, "workspace-local");
  const query = fake.prepared[0];
  assert.match(query.sql, /s\.workspace_id=\?/);
  assert.match(query.sql, /allowScheduling/);
  assert.deepEqual(query.values, ["workspace-local"]);
});

test("local schedule dispatcher materializes due tasks through a conditional batch", async () => {
  const fake = fakeD1([dueSchedule()]);
  const count = await enqueueDueSchedules(fake.db, "workspace-local");
  assert.equal(count, 1);
  assert.equal(fake.prepared.length, 4);
  assert.match(fake.prepared[1].sql, /WHERE id=\? AND workspace_id=\? AND status='active' AND next_run_at=\?/);
  assert.match(fake.prepared[2].sql, /INSERT OR IGNORE INTO tasks/);
  assert.match(fake.prepared[2].sql, /WHERE changes\(\)=1 AND EXISTS/);
  assert.match(fake.prepared[3].sql, /INSERT OR IGNORE INTO task_events/);
  assert.match(fake.prepared[3].sql, /id=\? AND workspace_id=\?/);
  assert.equal(fake.prepared[1].values[2], "workspace-local");
  assert.equal(fake.prepared[2].values[1], "workspace-local");
  assert.equal(fake.prepared[3].values[1], "workspace-local");
  assert.equal(fake.tasks.size, 1);
  assert.equal(fake.events.size, 1);
});

test("concurrent browser tabs cannot create duplicate tasks or schedule events for one due occurrence", async () => {
  const RealDate = globalThis.Date;
  const fixedNow = "2026-12-14T10:00:00.000Z";
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return new RealDate(fixedNow).getTime(); }
  };
  try {
    const fake = fakeD1([dueSchedule("schedule-race")]);
    const results = await Promise.all([
      enqueueDueSchedules(fake.db, "workspace-local"),
      enqueueDueSchedules(fake.db, "workspace-local"),
    ]);
    assert.equal(results.reduce((sum, count) => sum + count, 0), 1);
    assert.equal(fake.tasks.size, 1);
    assert.equal(fake.events.size, 1);
  } finally {
    globalThis.Date = RealDate;
  }
});

test("local schedule dispatcher reports no creation when conditional task insert loses a race", async () => {
  const fake = fakeD1([dueSchedule("schedule-lost-race")]);
  fake.db.batch = async () => [
    { success: true, meta: { changes: 0 } },
    { success: true, meta: { changes: 0 } },
    { success: true, meta: { changes: 0 } },
  ];
  assert.equal(await enqueueDueSchedules(fake.db, "workspace-local"), 0);
});
