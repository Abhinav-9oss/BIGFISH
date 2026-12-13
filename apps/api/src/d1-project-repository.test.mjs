import assert from "node:assert/strict";
import { test } from "node:test";
import { D1ProjectRepository } from "../.test-dist/d1-project-repository.js";

function createFakeD1({ rows = [] } = {}) {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql, values: [],
        bind(...values) { this.values = values; return this; },
        async all() { return { results: rows }; },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  return { db, prepared, batches };
}

test("lists projects only for the requested workspace and maps provider rows", async () => {
  const fake = createFakeD1({ rows: [{
    id: "project-1", name: "Alpha", description: "First", status: "active",
    created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-02T10:00:00Z",
  }] });
  const result = await new D1ProjectRepository(fake.db).listForWorkspace("workspace-1");
  assert.deepEqual(result, [{
    id: "project-1", workspaceId: "workspace-1", name: "Alpha", description: "First",
    status: "active", createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-02T10:00:00Z",
  }]);
  assert.deepEqual(fake.prepared[0].values, ["workspace-1"]);
  assert.match(fake.prepared[0].sql, /WHERE workspace_id = \\?/);
  assert.match(fake.prepared[0].sql, /ORDER BY updated_at DESC LIMIT 100/);
});

test("creates a project and audit event atomically with the authenticated actor", async () => {
  const fake = createFakeD1();
  const result = await new D1ProjectRepository(fake.db).createForWorkspace({
    id: "project-1", workspaceId: "workspace-1", name: "Alpha",
    description: "First", createdBy: "user-1",
  });
  assert.deepEqual(result, { id: "project-1", name: "Alpha", description: "First", status: "active" });
  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].length, 2);
  assert.deepEqual(fake.batches[0][0].values, ["project-1", "workspace-1", "Alpha", "First", "user-1"]);
  assert.equal(fake.batches[0][1].values[1], "workspace-1");
  assert.equal(fake.batches[0][1].values[2], "user-1");
  assert.equal(fake.batches[0][1].values[3], "project.created");
  assert.equal(fake.batches[0][1].values[5], "project-1");
});

test("rejects invalid project data before issuing writes", async () => {
  const fake = createFakeD1();
  await assert.rejects(new D1ProjectRepository(fake.db).createForWorkspace({
    id: "project-1", workspaceId: "workspace-1", name: " ", description: "", createdBy: "user-1",
  }), /INVALID_PROJECT/);
  assert.equal(fake.batches.length, 0);
});
