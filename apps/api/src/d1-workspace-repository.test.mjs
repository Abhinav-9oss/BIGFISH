import assert from "node:assert/strict";
import { test } from "node:test";
import { D1WorkspaceRepository } from "../.test-dist/d1-workspace-repository.js";

function createFakeD1() {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) {
          this.values = values;
          return this;
        },
        async first() {
          if (sql.includes("FROM users WHERE id")) {
            return { id: "user-123", email: "student@example.test", display_name: "Student" };
          }
          if (sql.includes("FROM workspaces WHERE id")) {
            return { id: "personal_user-123", name: "Student's workspace" };
          }
          if (sql.includes("FROM workspace_members")) {
            return {
              workspace_id: "personal_user-123",
              role: "owner",
              id: "user-123",
              email: "student@example.test",
              display_name: "Student",
            };
          }
          return null;
        },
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

test("D1 workspace adapter initializes a personal workspace atomically and maps domain records", async () => {
  const fake = createFakeD1();
  const repository = new D1WorkspaceRepository(fake.db);
  const result = await repository.ensurePersonalWorkspace({
    userId: "user-123",
    email: "STUDENT@EXAMPLE.TEST",
    displayName: "Student",
  });

  assert.deepEqual(result, {
    user: {
      id: "user-123",
      email: "student@example.test",
      displayName: "Student",
    },
    workspace: {
      id: "personal_user-123",
      name: "Student's workspace",
    },
  });
  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].length, 4);
  assert.deepEqual(fake.batches[0].map((statement) => statement.values), [
    ["user-123", "student@example.test", "Student"],
    ["personal_user-123", "Student's workspace"],
    ["personal_user-123", "user-123"],
    ["personal_user-123"],
  ]);
});

test("D1 workspace adapter returns only the caller's personal membership", async () => {
  const fake = createFakeD1();
  const repository = new D1WorkspaceRepository(fake.db);
  const result = await repository.findPersonalMembership("user-123");

  assert.deepEqual(result, {
    workspaceId: "personal_user-123",
    userId: "user-123",
    email: "student@example.test",
    displayName: "Student",
    role: "owner",
  });
  assert.deepEqual(fake.prepared[0].values, ["user-123", "personal_user-123"]);
  assert.match(fake.prepared[0].sql, /wm\.user_id=\?/);
  assert.match(fake.prepared[0].sql, /wm\.workspace_id=\?/);
});
