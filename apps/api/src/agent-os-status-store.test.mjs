import assert from "node:assert/strict";
import { test } from "node:test";
import { D1AgentOsStatusRepository } from "../.test-dist/agent-os-status-store.js";

function fakeD1({ agents = [], tasks = [], events = [], schedules = [], heartbeat = null } = {}) {
  const calls = [];
  const db = {
    prepare(sql) {
      const statement = { sql, values: [] };
      statement.bind = (...values) => { statement.values = values; return statement; };
      statement.all = async () => {
        calls.push(["all", statement.sql, statement.values]);
        if (statement.sql.includes("FROM agents")) return { results: agents };
        if (statement.sql.includes("FROM tasks")) return { results: tasks };
        if (statement.sql.includes("FROM task_events")) return { results: events };
        if (statement.sql.includes("FROM agent_schedules")) return { results: schedules };
        throw new Error("UNEXPECTED_QUERY");
      };
      statement.first = async () => {
        calls.push(["first", statement.sql, statement.values]);
        return heartbeat;
      };
      return statement;
    },
  };
  return { db, calls };
}

test("returns workspace-scoped dashboard data with normalized fields and safe task counts", async () => {
  const fake = fakeD1({
    agents: [{
      id: "a1", name: "Agent", description: "Test", role: "builder", status: "active",
      created_at: "2026-12-13T10:00:00Z", manager_agent_id: null,
      allow_delegation: 1, allow_scheduling: 0, max_concurrency: 3,
    }],
    tasks: [
      { status: "queued", total: 4 }, { status: "running", total: 2 },
      { status: "unknown", total: 99 }, { status: "failed", total: -1 },
    ],
    events: [{ id: "e1", event_type: "task.created", created_at: "2026-12-13T10:00:00Z", title: "Build" }],
    schedules: [{
      id: "s1", agent_id: "a1", title: "Daily", interval_minutes: 60,
      next_run_at: "2026-12-14T10:00:00Z", last_run_at: null, status: "active",
    }],
    heartbeat: {
      status: "ready", model_id: "local-model", model_ready: 1,
      available_memory_mb: 2048, last_checked_at: "2026-12-13T10:00:00Z", last_error_code: null,
    },
  });
  const result = await new D1AgentOsStatusRepository(fake.db).getWorkspaceStatus("workspace-1");
  assert.deepEqual(result.tasks, { queued: 4, running: 2, succeeded: 0, failed: 0, cancelled: 0 });
  assert.equal(result.agents[0].allowDelegation, true);
  assert.equal(result.agents[0].allowScheduling, false);
  assert.equal(result.agents[0].maxConcurrency, 3);
  assert.equal(result.schedules[0].agentId, "a1");
  assert.equal(result.recentEvents[0].eventType, "task.created");
  assert.equal(result.runtimeHeartbeat.modelReady, true);
  const agentQuery = fake.calls.find((call) => call[1].includes("FROM agents"));
  assert.match(agentQuery[1], /json_valid\(configuration_json\)/);
  for (const call of fake.calls.filter((item) => item[0] === "all")) {
    assert.deepEqual(call[2], ["workspace-1"]);
  }
});

test("uses safe defaults when the workspace has no rows or runtime heartbeat", async () => {
  const result = await new D1AgentOsStatusRepository(fakeD1().db).getWorkspaceStatus("workspace-1");
  assert.deepEqual(result, {
    agents: [],
    tasks: { queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 },
    schedules: [],
    recentEvents: [],
    runtimeHeartbeat: null,
  });
});

test("rejects an invalid workspace identifier before querying", async () => {
  const fake = fakeD1();
  await assert.rejects(new D1AgentOsStatusRepository(fake.db).getWorkspaceStatus(""), /INVALID_WORKSPACE_ID/);
  assert.equal(fake.calls.length, 0);
});

test("clamps malformed or excessive concurrency values to safe dashboard limits", async () => {
  const fake = fakeD1({ agents: [{
    id: "a1", name: "Agent", description: "", role: "builder", status: "active",
    created_at: "2026-12-13T10:00:00Z", manager_agent_id: null,
    allow_delegation: 0, allow_scheduling: 0, max_concurrency: 99,
  }] });
  const result = await new D1AgentOsStatusRepository(fake.db).getWorkspaceStatus("workspace-1");
  assert.equal(result.agents[0].maxConcurrency, 5);
});
