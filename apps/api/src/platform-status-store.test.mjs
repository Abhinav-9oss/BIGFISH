import assert from "node:assert/strict";
import { test } from "node:test";
import { D1PlatformStatusRepository } from "../.test-dist/platform-status-store.js";

function fakeD1({ tables = [], counts = {} } = {}) {
  const calls = [];
  const db = {
    prepare(sql) {
      const statement = { sql, values: [] };
      statement.bind = (...values) => { statement.values = values; return statement; };
      statement.all = async () => {
        calls.push(["all", statement.sql]);
        return { results: tables.map((name) => ({ name })) };
      };
      statement.first = async () => {
        calls.push(["first", statement.sql]);
        if (statement.sql.includes("SELECT 1 AS ok")) return { ok: 1 };
        const table = statement.sql.match(/FROM (workspaces|projects|agents|tasks|memories)/)?.[1];
        return table ? { total: counts[table] ?? 0 } : null;
      };
      return statement;
    },
  };
  return { db, calls };
}

test("checks database connectivity using a constant query", async () => {
  const fake = fakeD1();
  await new D1PlatformStatusRepository(fake.db).checkConnection();
  assert.deepEqual(fake.calls, [["first", "SELECT 1 AS ok"]]);
});

test("returns only whitelisted aggregate metrics and the actual table count", async () => {
  const fake = fakeD1({
    tables: ["workspaces", "projects", "agents", "tasks", "memories", "global_chat_messages", "sqlite_sequence"],
    counts: { workspaces: 2, projects: 3, agents: 4, tasks: 5, memories: 6 },
  });
  const result = await new D1PlatformStatusRepository(fake.db).getMetrics();
  assert.deepEqual(result, {
    workspaces: 2, projects: 3, agents: 4, tasks: 5, memories: 6, tableCount: 6,
  });
  const countQueries = fake.calls.filter((call) => call[0] === "first" && call[1].startsWith("SELECT COUNT"));
  assert.equal(countQueries.length, 5);
  assert.ok(countQueries.every((call) => /FROM (workspaces|projects|agents|tasks|memories)$/.test(call[1])));
});

test("returns zero for known tables absent from the current schema", async () => {
  const fake = fakeD1({ tables: ["workspaces"], counts: { workspaces: 1 } });
  assert.deepEqual(await new D1PlatformStatusRepository(fake.db).getMetrics(), {
    workspaces: 1, projects: 0, agents: 0, tasks: 0, memories: 0, tableCount: 1,
  });
  assert.equal(fake.calls.filter((call) => call[0] === "first" && call[1].startsWith("SELECT COUNT")).length, 1);
});
