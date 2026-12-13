import assert from "node:assert/strict";
import { test } from "node:test";
import { D1MemoryRepository } from "../.test-dist/d1-memory-repository.js";

function createFakeD1({ rows = [], deleteChanges = 1 } = {}) {
  const prepared = [];
  const batches = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async all() { return { results: rows }; },
        async run() {
          if (sql.startsWith("DELETE FROM memories")) return { success: true, meta: { changes: deleteChanges } };
          return { success: true, meta: { changes: 1 } };
        },
      };
      prepared.push(statement);
      return statement;
    },
    async batch(statements) {
      batches.push(statements);
      const changed = statements[0]?.sql.startsWith("DELETE FROM memories") ? deleteChanges : 1;
      return statements.map((_, index) => ({ success: true, meta: { changes: index === 0 ? changed : changed } }));
    },
  };
  return { db, prepared, batches };
}

test("lists only the requested user's workspace memories and maps consent safely", async () => {
  const fake = createFakeD1({ rows: [{
    id: "memory-1", memory_type: "note", content: "Remember this",
    metadata_json: "{}", source: "user_approved_summary", training_consent: 1,
    created_at: "2026-12-01T10:00:00.000Z", expires_at: null,
  }, {
    id: "memory-2", memory_type: "note", content: "Unknown source",
    metadata_json: "{}", source: "unexpected", training_consent: 1,
    created_at: "2026-12-01T09:00:00.000Z", expires_at: null,
  }] });
  const result = await new D1MemoryRepository(fake.db).listForUser("workspace-1", "user-1");
  assert.equal(result.length, 2);
  assert.equal(result[0].source, "user_approved_summary");
  assert.equal(result[0].trainingConsent, true);
  assert.equal(result[1].source, "system");
  assert.deepEqual(fake.prepared[0].values, ["workspace-1", "user-1"]);
  assert.match(fake.prepared[0].sql, /workspace_id = \?/);
  assert.match(fake.prepared[0].sql, /user_id = \?/);
  assert.match(fake.prepared[0].sql, /scope = 'user'/);
  assert.match(fake.prepared[0].sql, /ORDER BY created_at DESC LIMIT 100/);
});

test("creates user memory and audit event atomically with training disabled", async () => {
  const fake = createFakeD1();
  const result = await new D1MemoryRepository(fake.db).createForUser({
    id: "memory-1", workspaceId: "workspace-1", userId: "user-1",
    memoryType: "note", content: "A private note", metadataJson: "{}", expiresAt: null,
  });
  assert.deepEqual(result, {
    id: "memory-1", memoryType: "note", content: "A private note",
    metadataJson: "{}", source: "user_created", trainingConsent: false,
  });
  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].length, 2);
  assert.deepEqual(fake.batches[0][0].values, [
    "memory-1", "workspace-1", "user-1", "note", "A private note", "{}", null,
  ]);
  assert.equal(fake.batches[0][1].values[1], "workspace-1");
  assert.equal(fake.batches[0][1].values[2], "user-1");
  assert.equal(fake.batches[0][1].values[3], "memory.created");
  assert.equal(fake.batches[0][1].values[5], "memory-1");
});

test("rejects malformed or oversized memory before writing", async () => {
  const fake = createFakeD1();
  const repository = new D1MemoryRepository(fake.db);
  await assert.rejects(repository.createForUser({
    id: "memory-1", workspaceId: "workspace-1", userId: "user-1",
    memoryType: "invalid type", content: "x", metadataJson: "{}", expiresAt: null,
  }), /INVALID_MEMORY/);
  await assert.rejects(repository.createForUser({
    id: "memory-1", workspaceId: "workspace-1", userId: "user-1",
    memoryType: "note", content: "x", metadataJson: "{", expiresAt: null,
  }), /INVALID_MEMORY_METADATA/);
  assert.equal(fake.batches.length, 0);
});

test("deletes only within workspace and user scope with an atomic audit event", async () => {
  const fake = createFakeD1();
  const repository = new D1MemoryRepository(fake.db);
  assert.equal(await repository.deleteForUser("workspace-1", "user-1", "memory-1"), true);
  assert.deepEqual(fake.prepared[0].values, ["memory-1", "workspace-1", "user-1"]);
  assert.match(fake.prepared[0].sql, /scope = 'user'/);
  assert.match(fake.prepared[1].sql, /WHERE changes\(\) = 1/);
  assert.equal(fake.prepared[1].values[1], "workspace-1");
  assert.equal(fake.prepared[1].values[2], "user-1");
  assert.equal(fake.prepared[1].values[3], "memory.deleted");
  assert.equal(fake.prepared[1].values[5], "memory-1");
  assert.equal(fake.batches.length, 1);
  assert.equal(fake.batches[0].length, 2);
});

test("does not create an audit event when the scoped memory does not exist", async () => {
  const fake = createFakeD1({ deleteChanges: 0 });
  assert.equal(await new D1MemoryRepository(fake.db).deleteForUser("workspace-1", "user-1", "missing"), false);
  assert.equal(fake.prepared.length, 2);
  assert.equal(fake.batches.length, 1);
});
