import assert from "node:assert/strict";
import { test } from "node:test";
import { D1BrowserSessionRepository } from "../.test-dist/browser-session-store.js";

function fakeD1({ firstRow = null, changes = 1 } = {}) {
  const prepared = [];
  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) { this.values = values; return this; },
        async first() { return firstRow; },
        async run() { return { success: true, meta: { changes } }; },
      };
      prepared.push(statement);
      return statement;
    },
  };
  return { db, prepared };
}

test("prunes expired browser sessions using both idle and hard expiry", async () => {
  const fake = fakeD1({ changes: 3 });
  assert.equal(await new D1BrowserSessionRepository(fake.db).pruneExpired(), 3);
  assert.match(fake.prepared[0].sql, /expires_at<=/);
  assert.match(fake.prepared[0].sql, /hard_expires_at<=/);
});

test("reserves only within the user's workspace and configured concurrency bound", async () => {
  const fake = fakeD1();
  const result = await new D1BrowserSessionRepository(fake.db).reserveForUser({
    id: "session-1", workspaceId: "workspace-1", userId: "user-1",
    provisionalRuntimeSessionId: "pending:session-1",
    expiresAt: "2026-12-13T15:00:00.000Z",
    hardExpiresAt: "2026-12-13T15:05:00.000Z",
    maxActiveSessions: 2,
  });
  assert.equal(result, true);
  assert.match(fake.prepared[0].sql, /workspace_id=\?/);
  assert.match(fake.prepared[0].sql, /user_id=\?/);
  assert.match(fake.prepared[0].sql, /< \?/);
  assert.deepEqual(fake.prepared[0].values, [
    "session-1", "workspace-1", "user-1", "pending:session-1",
    "2026-12-13T15:00:00.000Z", "2026-12-13T15:05:00.000Z",
    "workspace-1", "user-1", 2,
  ]);
});

test("rejects unsafe reservation parameters before touching D1", async () => {
  const fake = fakeD1();
  await assert.rejects(new D1BrowserSessionRepository(fake.db).reserveForUser({
    id: "session-1", workspaceId: "workspace-1", userId: "user-1",
    provisionalRuntimeSessionId: "runtime-session",
    expiresAt: "2026-12-13T15:00:00.000Z",
    hardExpiresAt: "2026-12-13T15:05:00.000Z",
    maxActiveSessions: 3,
  }), /INVALID_BROWSER_SESSION_RESERVATION/);
  assert.equal(fake.prepared.length, 0);
});

test("updates a pending session exactly once and only within its tenant", async () => {
  const fake = fakeD1();
  assert.equal(await new D1BrowserSessionRepository(fake.db).setRuntimeSession(
    "workspace-1", "user-1", "session-1", "runtime-1",
    "2026-12-13T15:00:00.000Z", "2026-12-13T15:05:00.000Z",
  ), true);
  assert.match(fake.prepared[0].sql, /runtime_session_id LIKE 'pending:%'/);
  assert.deepEqual(fake.prepared[0].values.slice(3), ["session-1", "workspace-1", "user-1"]);
});

test("maps only the requested user's browser session", async () => {
  const fake = fakeD1({ firstRow: {
    id: "session-1", runtime_session_id: "runtime-1",
    expires_at: "2026-12-13T15:00:00.000Z",
    hard_expires_at: "2026-12-13T15:05:00.000Z",
  } });
  assert.deepEqual(await new D1BrowserSessionRepository(fake.db).getForUser(
    "workspace-1", "user-1", "session-1",
  ), {
    id: "session-1", runtimeSessionId: "runtime-1",
    expiresAt: "2026-12-13T15:00:00.000Z",
    hardExpiresAt: "2026-12-13T15:05:00.000Z",
  });
  assert.deepEqual(fake.prepared[0].values, ["session-1", "workspace-1", "user-1"]);
});

test("deletes and touches only a matching workspace/user session", async () => {
  const fake = fakeD1();
  const repository = new D1BrowserSessionRepository(fake.db);
  assert.equal(await repository.deleteForUser("workspace-1", "user-1", "session-1"), true);
  assert.deepEqual(fake.prepared[0].values, ["session-1", "workspace-1", "user-1"]);
  assert.equal(await repository.touchForUser(
    "workspace-1", "user-1", "session-1", "2026-12-13T15:01:00.000Z",
  ), true);
  assert.deepEqual(fake.prepared[1].values, [
    "2026-12-13T15:01:00.000Z", "session-1", "workspace-1", "user-1",
  ]);
});

test("does not claim success when a session has already been removed", async () => {
  const fake = fakeD1({ changes: 0 });
  assert.equal(await new D1BrowserSessionRepository(fake.db).touchForUser(
    "workspace-1", "user-1", "missing", "2026-12-13T15:01:00.000Z",
  ), false);
  assert.equal(await new D1BrowserSessionRepository(fake.db).deleteForUser(
    "workspace-1", "user-1", "missing",
  ), false);
});

test("rejects a runtime lease whose idle expiry exceeds its hard lifetime", async () => {
  const fake = fakeD1();
  await assert.rejects(new D1BrowserSessionRepository(fake.db).setRuntimeSession(
    "workspace-1", "user-1", "session-1", "runtime-1",
    "2026-12-13T15:06:00.000Z", "2026-12-13T15:05:00.000Z",
  ), /INVALID_BROWSER_RUNTIME_SESSION/);
  assert.equal(fake.prepared.length, 0);
});
