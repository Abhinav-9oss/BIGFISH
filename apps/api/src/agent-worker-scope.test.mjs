import assert from "node:assert/strict";
import { test } from "node:test";
import { enqueueDueSchedules, runAgentWorker } from "../.test-dist/agent-worker.js";

function createFakeD1() {
  const prepared = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async all() { return { results: [] }; },
        async first() {
          if (sql.includes("FROM workspace_members")) return { user_id: "owner-1" };
          return null;
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  return { db, prepared };
}

test("native worker fails closed without an explicit workspace scope", async () => {
  const fake = createFakeD1();
  const result = await runAgentWorker({ DB: fake.db });

  assert.deepEqual(result, { status: "disabled", schedulesEnqueued: 0 });
  assert.equal(fake.prepared.length, 1);
  assert.match(fake.prepared[0].sql, /agent_runtime_heartbeats/);
  assert.equal(fake.prepared.some((item) => item.sql.includes("FROM agent_schedules")), false);
});

test("due schedule discovery is constrained to the configured workspace", async () => {
  const fake = createFakeD1();
  await enqueueDueSchedules(fake.db, "workspace-allowed");

  const query = fake.prepared[0];
  assert.match(query.sql, /s\.workspace_id=\?/);
  assert.deepEqual(query.values, ["workspace-allowed"]);
});

test("configured native runtime registers a heartbeat even when its workspace is idle", async () => {
  const fake = createFakeD1();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    models: [{ name: "qwen3:latest" }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });

  try {
    const result = await runAgentWorker({
      DB: fake.db,
      WORKER_AGENT_WORKSPACE_ID: "workspace-allowed",
      LOCAL_RUNTIME_URL: "https://runtime.example",
      LOCAL_RUNTIME_KIND: "ollama",
      LOCAL_MODEL_ID: "qwen3:latest",
    });

    assert.equal(result.status, "idle");
    const nodeRegistration = fake.prepared.find((item) => item.sql.includes("INSERT INTO compute_nodes"));
    assert.ok(nodeRegistration, "idle native runtime must still refresh its node heartbeat");
    assert.equal(nodeRegistration.values[1], "workspace-allowed");
    const queuedTaskQuery = fake.prepared.find((item) => item.sql.includes("FROM tasks WHERE workspace_id=?"));
    assert.ok(queuedTaskQuery, "queued task discovery must be workspace-scoped");
    assert.deepEqual(queuedTaskQuery.values, ["workspace-allowed"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
