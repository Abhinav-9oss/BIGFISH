import assert from "node:assert/strict";
import { test } from "node:test";
import { handleShadowEnvironmentRequest } from "../.test-dist/shadow-environments.js";

test("environment listing is scoped to both workspace and authenticated owner", async () => {
  const prepared = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async all() { return { results: [] }; },
      };
      prepared.push(statement);
      return statement;
    },
  };
  const respond = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const response = await handleShadowEnvironmentRequest(
    new Request("https://api.example.test/v1/shadow/environments"),
    db,
    "workspace-1",
    "user-1",
    respond,
  );
  assert.equal(response.status, 200);
  assert.match(prepared[0].sql, /WHERE workspace_id=\? AND owner_id=\?/);
  assert.deepEqual(prepared[0].values, ["workspace-1", "user-1"]);
});
