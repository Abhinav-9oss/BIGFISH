import assert from "node:assert/strict";
import { test } from "node:test";
import { D1AgentRepository } from "../.test-dist/agent-store.js";

function createFakeD1({
  agentRow = null,
  agentRows = [],
  reportRows = [],
  runChanges = 1,
  batchChanges = 1,
} = {}) {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() {
          if (sql.includes("SELECT id,workspace_id,name,description,role,status,configuration_json")) return agentRow;
          if (sql.includes("SELECT configuration_json FROM agents")) return agentRow ? { configuration_json: agentRow.configuration_json } : null;
          return null;
        },
        async all() {
          return { results: sql.includes("SELECT id,name FROM agents") ? reportRows : agentRows };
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
      return statements.map(() => ({ success: true, meta: { changes: batchChanges } }));
    },
  };
  return { db, prepared, batches };
}

test("rejects agent creation without an authenticated audit actor before writing", async () => {
  const fake = createFakeD1();
  await assert.rejects(() => new D1AgentRepository(fake.db).createForWorkspace({
    id: "agent-1", workspaceId: "workspace-1", createdBy: "", name: "Research",
    description: "", role: "research", managerAgentId: null,
    allowDelegation: false, allowScheduling: false, maxConcurrency: 1,
  }), /INVALID_AGENT/);
  assert.equal(fake.batches.length, 0);
  assert.equal(fake.prepared.length, 0);
});

test("loads a workspace-scoped agent and safely normalizes configuration", async () => {
  const fake = createFakeD1({ agentRow: {
    id: "agent-1", workspace_id: "workspace-1", name: "Research",
    description: "Research tasks", role: "research", status: "active",
    configuration_json: JSON.stringify({ managerAgentId: "manager-1", allowDelegation: true }),
  } });
  const result = await new D1AgentRepository(fake.db).get("workspace-1", "agent-1");
  assert.deepEqual(result, {
    id: "agent-1", workspaceId: "workspace-1", name: "Research",
    description: "Research tasks", role: "research", status: "active",
    managerAgentId: "manager-1", allowDelegation: true,
  });
  assert.deepEqual(fake.prepared[0].values, ["agent-1", "workspace-1"]);
});

test("lists agents within a workspace and normalizes provider configuration", async () => {
  const fake = createFakeD1({ agentRows: [{
    id: "agent-1", name: "Research", description: "Research tasks",
    role: "research", status: "active", created_at: "2026-12-01T10:00:00Z",
    configuration_json: JSON.stringify({
      managerAgentId: "manager-1", allowDelegation: true,
      allowScheduling: true, maxConcurrency: 99,
    }),
  }] });
  const result = await new D1AgentRepository(fake.db).listForWorkspace("workspace-1");
  assert.deepEqual(result, [{
    id: "agent-1", name: "Research", description: "Research tasks",
    role: "research", status: "active", createdAt: "2026-12-01T10:00:00Z",
    managerAgentId: "manager-1", allowDelegation: true,
    allowScheduling: true, maxConcurrency: 5,
  }]);
  assert.deepEqual(fake.prepared[0].values, ["workspace-1"]);
  assert.match(fake.prepared[0].sql, /WHERE workspace_id = \?/);
});

test("creates an agent only when its optional manager belongs to the workspace", async () => {
  const fake = createFakeD1();
  const result = await new D1AgentRepository(fake.db).createForWorkspace({
    id: "agent-1", workspaceId: "workspace-1", createdBy: "owner-1", name: "Research",
    description: "Research tasks", role: "research", managerAgentId: "manager-1",
    allowDelegation: true, allowScheduling: false, maxConcurrency: 2,
  });
  assert.deepEqual(result, {
    id: "agent-1", name: "Research", description: "Research tasks",
    role: "research", managerAgentId: "manager-1", allowDelegation: true,
    allowScheduling: false, maxConcurrency: 2, status: "draft",
  });
  assert.equal(fake.batches.length, 1);
  assert.match(fake.batches[0][0].sql, /EXISTS/);
  assert.deepEqual(fake.batches[0][0].values.slice(-3), ["manager-1", "manager-1", "workspace-1"]);
  assert.match(fake.batches[0][1].sql, /changes\(\) = 1/);
  assert.equal(fake.batches[0][1].values[3], "agent.created");
  assert.deepEqual(fake.batches[0][1].values.slice(1), [
    "workspace-1", "owner-1", "agent.created", "agent", "agent-1", "agent-1", "workspace-1",
  ]);
});

test("returns null when the manager is outside the workspace", async () => {
  const fake = createFakeD1({ batchChanges: 0 });
  const result = await new D1AgentRepository(fake.db).createForWorkspace({
    id: "agent-1", workspaceId: "workspace-1", createdBy: "owner-1", name: "Research",
    description: "", role: "research", managerAgentId: "foreign-manager",
    allowDelegation: false, allowScheduling: false, maxConcurrency: 1,
  });
  assert.equal(result, null);
});

test("updates policy while preserving other configuration and recording an audit event", async () => {
  const original = JSON.stringify({ managerAgentId: "manager-1", customFlag: true });
  const fake = createFakeD1({ agentRow: { configuration_json: original } });
  const result = await new D1AgentRepository(fake.db).updatePolicy(
    "workspace-1", "agent-1", "owner-1",
    { allowDelegation: true, allowScheduling: false, maxConcurrency: 3 },
  );
  assert.equal(result, "updated");
  assert.equal(fake.batches.length, 1);
  const updated = JSON.parse(fake.batches[0][0].values[0]);
  assert.deepEqual(updated, {
    managerAgentId: "manager-1", customFlag: true,
    allowDelegation: true, allowScheduling: false, maxConcurrency: 3,
  });
  assert.equal(fake.batches[0][0].values[1], "agent-1");
  assert.equal(fake.batches[0][0].values[2], "workspace-1");
  assert.equal(fake.batches[0][0].values[3], original);
  assert.match(fake.batches[0][1].sql, /changes\(\) = 1/);
  assert.equal(fake.batches[0][1].values[2], "owner-1");
  assert.equal(fake.batches[0][1].values[3], "agent.policy_updated");
});

test("rejects malformed agent configuration without writing", async () => {
  const fake = createFakeD1({ agentRow: { configuration_json: "{" } });
  const result = await new D1AgentRepository(fake.db).updatePolicy(
    "workspace-1", "agent-1", "owner-1",
    { allowDelegation: true, allowScheduling: true, maxConcurrency: 1 },
  );
  assert.equal(result, "invalid_configuration");
  assert.equal(fake.batches.length, 0);
});

test("sets status and audits only a successful workspace-scoped transition", async () => {
  const fake = createFakeD1();
  assert.equal(await new D1AgentRepository(fake.db).setStatus(
    "workspace-1", "agent-1", "owner-1", "active",
  ), true);
  assert.deepEqual(fake.batches[0][0].values, ["active", "agent-1", "workspace-1"]);
  assert.match(fake.batches[0][1].sql, /changes\(\) = 1/);
  assert.equal(fake.batches[0][1].values[2], "owner-1");
  assert.equal(fake.batches[0][1].values[3], "agent.activated");
});

test("does not audit status changes for missing agents", async () => {
  const fake = createFakeD1({ batchChanges: 0 });
  assert.equal(await new D1AgentRepository(fake.db).setStatus(
    "workspace-1", "missing-agent", "owner-1", "paused",
  ), false);
});
