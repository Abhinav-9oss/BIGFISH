import assert from "node:assert/strict";
import { test } from "node:test";
import { D1AgentOSStatusRepository } from "../.test-dist/agent-os-status-store.js";

function createFakeD1({ agents = [], taskCounts = [], events = [], schedules = [] } = {}) {
  const prepared = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async all() {
          if (sql.includes("FROM agents")) return { results: agents };
          if (sql.includes("FROM tasks")) return { results: taskCounts };
          if (sql.includes("FROM task_events")) return { results: events };
          if (sql.includes("FROM agent_schedules")) return { results: schedules };
          return { results: [] };
        },
      };
      prepared.push(statement);
      return statement;
    },
  };
  return { db, prepared };
}

test("returns workspace-scoped Agent OS status and normalizes agent configuration", async () => {
  const fake = createFakeD1({
    agents: [{
      id: "agent-1", name: "Research", description: "Research tasks", role: "research",
      status: "active", created_at: "2026-12-14T10:00:00Z", manager_agent_id: "manager-1",
      allow_delegation: 1, allow_scheduling: 0, max_concurrency: 99,
    }],
    taskCounts: [{ status: "queued", total: 4 }, { status: "succeeded", total: 2 }],
    events: [{ id: "event-1", event_type: "task.created", created_at: "2026-12-14T10:01:00Z", title: "Research" }],
    schedules: [{
      id: "schedule-1", agent_id: "agent-1", title: "Daily review", interval_minutes: 1440,
      next_run_at: "2026-12-15T10:00:00Z", last_run_at: null, status: "active",
    }],
  });
  const result = await new D1AgentOSStatusRepository(fake.db).getWorkspaceSnapshot("workspace-1");
  assert.deepEqual(result, {
    agents: [{
      id: "agent-1", name: "Research", description: "Research tasks", role: "research",
      status: "active", createdAt: "2026-12-14T10:00:00Z", managerAgentId: "manager-1",
      allowDelegation: true, allowScheduling: false, maxConcurrency: 5,
    }],
    taskCounts: [{ status: "queued", total: 4 }, { status: "succeeded", total: 2 }],
    recentEvents: [{
      id: "event-1", eventType: "task.created", createdAt: "2026-12-14T10:01:00Z", title: "Research",
    }],
    schedules: [{
      id: "schedule-1", agentId: "agent-1", title: "Daily review", intervalMinutes: 1440,
      nextRunAt: "2026-12-15T10:00:00Z", lastRunAt: null, status: "active",
    }],
  });
  assert.equal(fake.prepared.length, 4);
  for (const statement of fake.prepared) {
    assert.deepEqual(statement.values, ["workspace-1"]);
    assert.match(statement.sql, /workspace_id\s*=\s*\?/);
    assert.equal(statement.sql.includes("workspace-1"), false);
  }
});

test("clamps malformed or out-of-range agent concurrency to a safe default", async () => {
  const fake = createFakeD1({
    agents: [
      { id: "agent-1", name: "A", description: "", role: "assistant", status: "draft", created_at: "a", manager_agent_id: null, allow_delegation: 0, allow_scheduling: 0, max_concurrency: 0 },
      { id: "agent-2", name: "B", description: "", role: "assistant", status: "active", created_at: "b", manager_agent_id: null, allow_delegation: 0, allow_scheduling: 1, max_concurrency: "invalid" },
    ],
  });
  const result = await new D1AgentOSStatusRepository(fake.db).getWorkspaceSnapshot("workspace-2");
  assert.deepEqual(result.agents.map(agent => agent.maxConcurrency), [1, 1]);
  assert.deepEqual(result.agents.map(agent => agent.allowScheduling), [false, true]);
});

test("returns empty arrays when a workspace has no Agent OS records", async () => {
  const fake = createFakeD1();
  const result = await new D1AgentOSStatusRepository(fake.db).getWorkspaceSnapshot("empty-workspace");
  assert.deepEqual(result, { agents: [], taskCounts: [], recentEvents: [], schedules: [] });
});
