import assert from "node:assert/strict";
import { test } from "node:test";
import { getWorkspaceMetrics } from "../.test-dist/status-metrics.js";
import worker from "../.test-dist/index.js";

test("workspace metrics bind every tenant and private-memory scope", async () => {
  const statements = [];
  const db = {
    prepare(sql) {
      const statement = { sql, values: [], index: statements.length + 1 };
      statements.push(statement);
      return {
        bind(...values) { statement.values = values; return this; },
        async first() { return { total: statement.index * 3 }; },
      };
    },
  };

  const metrics = await getWorkspaceMetrics(db, "workspace_alpha", "user_alpha");

  assert.deepEqual(metrics, {
    workspaces: 3, projects: 6, agents: 9, tasks: 12, memories: 15,
  });
  assert.equal(statements.length, 5);
  for (const statement of statements) {
    assert.match(statement.sql, /WHERE/);
    assert.ok(statement.sql.includes("workspace_id = ?") || statement.sql.includes("id = ?"));
  }
  assert.deepEqual(statements.map((statement) => statement.values), [
    ["workspace_alpha"],
    ["workspace_alpha"],
    ["workspace_alpha"],
    ["workspace_alpha"],
    ["workspace_alpha", "user_alpha"],
  ]);
  assert.match(statements[4].sql, /user_id = \?/);
});

test("public status response does not disclose cross-workspace aggregate metrics", async () => {
  const statements = [];
  const db = {
    prepare(sql) {
      statements.push(sql);
      return {
        bind() { return this; },
        async all() {
          return { results: [{ name: "workspaces" }, { name: "projects" }, { name: "agents" }, { name: "tasks" }, { name: "memories" }] };
        },
        async first() { return { total: 999 }; },
      };
    },
  };

  const response = await worker.fetch(new Request("https://bigfish-api.test/v1/status"), { DB: db }, {});
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.platform, "BIGFISH");
  assert.equal(body.services.persistence, "online");
  assert.equal(Object.hasOwn(body, "metrics"), false);
  assert.equal(statements.some((sql) => /COUNT\s*\(/i.test(sql)), false);
});
