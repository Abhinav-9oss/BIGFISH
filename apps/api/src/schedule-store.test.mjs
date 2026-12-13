import assert from "node:assert/strict";
import { test } from "node:test";
import { D1ScheduleRepository } from "../.test-dist/schedule-store.js";

function createFakeD1({ scheduleRows = [], agentRow = null, runChanges = 1 } = {}) {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async all() { return { results: scheduleRows }; },
        async first() { return agentRow; },
        async run() { return { success: true, meta: { changes: runChanges } }; },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map((_, index) => ({ success: true, meta: { changes: index === 0 ? runChanges : 1 } }));
    },
  };
  return { db, prepared, batches };
}

test("lists schedules only for the requested workspace and maps provider rows", async () => {
  const fake = createFakeD1({ scheduleRows: [{
    id: "schedule-1", agent_id: "agent-1", agent_name: "Research",
    title: "Daily review", interval_minutes: 60,
    next_run_at: "2026-12-01T11:00:00Z", last_run_at: null,
    status: "active", created_at: "2026-12-01T10:00:00Z",
  }] });
  const result = await new D1ScheduleRepository(fake.db).listForWorkspace("workspace-1");
  assert.deepEqual(result, [{
    id: "schedule-1", agentId: "agent-1", agentName: "Research",
    title: "Daily review", intervalMinutes: 60,
    nextRunAt: "2026-12-01T11:00:00Z", lastRunAt: null,
    status: "active", createdAt: "2026-12-01T10:00:00Z",
  }]);
  assert.deepEqual(fake.prepared[0].values, ["workspace-1"]);
  assert.match(fake.prepared[0].sql, /s\.workspace_id=\?/);
});

test("creates a schedule only for an active scheduling-enabled agent", async () => {
  const config = JSON.stringify({ allowScheduling: true });
  const fake = createFakeD1({ agentRow: { configuration_json: config } });
  const result = await new D1ScheduleRepository(fake.db).createForWorkspace({
    id: "schedule-1", workspaceId: "workspace-1", agentId: "agent-1",
    createdBy: "owner-1", title: "Daily review", instructions: "Review progress",
    intervalMinutes: 60,
  });
  assert.deepEqual(result, {
    status: "created",
    schedule: {
      id: "schedule-1", agentId: "agent-1", title: "Daily review",
      intervalMinutes: 60, status: "active",
    },
  });
  assert.deepEqual(fake.prepared[0].values, ["agent-1", "workspace-1"]);
  assert.match(fake.prepared[1].sql, /status='active'/);
  assert.match(fake.prepared[1].sql, /configuration_json=\?/);
  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].length, 2);
  assert.deepEqual(fake.prepared[1].values, [
    "schedule-1", "workspace-1", "agent-1", "owner-1", "Daily review",
    JSON.stringify({ instructions: "Review progress" }), 60, 60,
    "agent-1", "workspace-1", config,
  ]);
  assert.match(fake.prepared[2].sql, /WHERE changes\(\) = 1/);
  assert.equal(fake.prepared[2].values[2], "owner-1");
  assert.equal(fake.prepared[2].values[3], "schedule.created");
});

test("rejects missing or inactive agents", async () => {
  const fake = createFakeD1({ agentRow: null });
  const result = await new D1ScheduleRepository(fake.db).createForWorkspace({
    id: "schedule-1", workspaceId: "workspace-1", agentId: "agent-1",
    createdBy: "owner-1", title: "Daily review", instructions: "Review progress",
    intervalMinutes: 60,
  });
  assert.deepEqual(result, { status: "active_agent_not_found" });
  assert.equal(fake.prepared.length, 1);
});

test("rejects agents without explicit scheduling permission", async () => {
  const fake = createFakeD1({ agentRow: { configuration_json: JSON.stringify({ allowScheduling: false }) } });
  const result = await new D1ScheduleRepository(fake.db).createForWorkspace({
    id: "schedule-1", workspaceId: "workspace-1", agentId: "agent-1",
    createdBy: "owner-1", title: "Daily review", instructions: "Review progress",
    intervalMinutes: 60,
  });
  assert.deepEqual(result, { status: "scheduling_not_allowed" });
  assert.equal(fake.prepared.length, 1);
});

test("rejects malformed agent policy and detects policy changes before insert", async () => {
  const malformed = createFakeD1({ agentRow: { configuration_json: "{" } });
  assert.deepEqual(await new D1ScheduleRepository(malformed.db).createForWorkspace({
    id: "schedule-1", workspaceId: "workspace-1", agentId: "agent-1",
    createdBy: "owner-1", title: "Daily review", instructions: "Review progress",
    intervalMinutes: 60,
  }), { status: "scheduling_not_allowed" });

  const changed = createFakeD1({
    agentRow: { configuration_json: JSON.stringify({ allowScheduling: true }) },
    runChanges: 0,
  });
  assert.deepEqual(await new D1ScheduleRepository(changed.db).createForWorkspace({
    id: "schedule-1", workspaceId: "workspace-1", agentId: "agent-1",
    createdBy: "owner-1", title: "Daily review", instructions: "Review progress",
    intervalMinutes: 60,
  }), { status: "agent_changed" });
});

test("updates schedule status only within the requested workspace", async () => {
  const fake = createFakeD1();
  assert.equal(await new D1ScheduleRepository(fake.db).setStatus("workspace-1", "schedule-1", "owner-1", "paused"), true);
  assert.deepEqual(fake.prepared[0].values, ["paused", "schedule-1", "workspace-1"]);
  assert.equal(fake.prepared[1].values[2], "owner-1");
  assert.equal(fake.prepared[1].values[3], "schedule.paused");
  assert.equal(fake.batches.length, 1);
});
