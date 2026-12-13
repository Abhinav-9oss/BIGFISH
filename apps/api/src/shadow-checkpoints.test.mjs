import assert from "node:assert/strict";
import { test } from "node:test";
import { handleShadowEnvironmentRequest } from "../.test-dist/shadow-environments.js";
import { sha256Hex } from "../.test-dist/checkpoint-engine.js";

function fakeD1({ prior = null, latest = { id: "cp-499", sequence: 499 }, total = 499 } = {}) {
  const prepared = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql, values: [],
        bind(...values) { this.values = values; return this; },
        async first() {
          if (sql.includes("FROM shadow_environments WHERE id=?")) return { id: "env-1", status: "waiting_for_host" };
          if (sql.includes("FROM universal_checkpoints WHERE environment_id=? AND idempotency_key=?")) return prior;
          if (sql.includes("SELECT id,sequence FROM universal_checkpoints")) return latest;
          if (sql.includes("COUNT(*) AS total FROM universal_checkpoints")) return { total };
          if (sql.includes("WHERE id=? AND workspace_id=? AND owner_id=?")) return {
            id: "cp-500", adapter_type: "workflow", adapter_version: "1.0.0",
            engine_version: "1.0.0", schema_version: 1, sequence: 500,
            parent_checkpoint_id: "cp-499", task_id: null, step_id: "step-1",
            payload_json: JSON.stringify({ value: "saved" }),
            payload_sha256: "a".repeat(64), compatibility_json: "{}",
            created_at: "2026-12-13T18:00:00.000Z",
          };
          return null;
        },
        async run() { return { success: true, meta: { changes: 1 } }; },
      };
      prepared.push(statement);
      return statement;
    },
  };
  return { db, prepared };
}

const respond = (body, status = 200) => new Response(JSON.stringify(body), { status });
const requestBody = {
  adapterType: "workflow", adapterVersion: "1.0.0", idempotencyKey: "request-0001",
  expectedLatestSequence: 499, taskId: null, stepId: "step-1",
  compatibility: {}, payload: { value: "saved" },
};
const makeRequest = (body) => new Request("https://api.example.test/v1/shadow/environments/11111111-1111-4111-8111-111111111111/checkpoints", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

test("checkpoint insert enforces retention inside the atomic SQL statement", async () => {
  const fake = fakeD1();
  const response = await handleShadowEnvironmentRequest(
    makeRequest(requestBody), fake.db, "workspace-1", "user-1", respond,
  );
  assert.equal(response.status, 201);
  const insert = fake.prepared.find((statement) => statement.sql.startsWith("INSERT INTO universal_checkpoints"));
  assert.ok(insert);
  assert.match(insert.sql, /SELECT COUNT\(\*\) FROM universal_checkpoints WHERE environment_id=\?\) < \?/);
  assert.deepEqual(insert.values.slice(-4), ["11111111-1111-4111-8111-111111111111", 499, "11111111-1111-4111-8111-111111111111", 500]);
});

test("idempotency keys cannot replay the same payload under different checkpoint metadata", async () => {
  const digest = await sha256Hex(JSON.stringify(requestBody.payload));
  const fake = fakeD1({ prior: {
    id: "cp-existing", adapter_type: "workflow", adapter_version: "1.0.0",
    task_id: null, step_id: "step-1", payload_sha256: digest, compatibility_json: "{}",
    sequence: 12, created_at: "2026-12-13T17:00:00.000Z",
  } });
  const response = await handleShadowEnvironmentRequest(
    makeRequest({ ...requestBody, adapterType: "browser" }),
    fake.db, "workspace-1", "user-1", respond,
  );
  assert.equal(response.status, 409);
  assert.equal(fake.prepared.some((statement) => statement.sql.startsWith("INSERT INTO universal_checkpoints")), false);
});

test("idempotency keys cannot replay with different compatibility requirements", async () => {
  const digest = await sha256Hex(JSON.stringify(requestBody.payload));
  const fake = fakeD1({ prior: {
    id: "cp-existing", adapter_type: "workflow", adapter_version: "1.0.0",
    task_id: null, step_id: "step-1", payload_sha256: digest,
    compatibility_json: "{}", sequence: 12, created_at: "2026-12-13T17:00:00.000Z",
  } });
  const response = await handleShadowEnvironmentRequest(
    makeRequest({ ...requestBody, compatibility: { requiredFeatures: ["terminal-v2"] } }),
    fake.db, "workspace-1", "user-1", respond,
  );
  assert.equal(response.status, 409);
});
