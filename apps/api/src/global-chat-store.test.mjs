import assert from "node:assert/strict";
import { test } from "node:test";
import { D1GlobalChatRepository } from "../.test-dist/global-chat-store.js";

function fakeD1({ runChanges = 1, allRows = [], firstRows = [] } = {}) {
  const calls = [];
  let firstIndex = 0;
  const db = {
    prepare(sql) {
      const statement = { sql, values: [] };
      statement.bind = (...values) => { statement.values = values; return statement; };
      statement.run = async () => { calls.push(["run", statement.sql, statement.values]); return { meta: { changes: runChanges } }; };
      statement.all = async () => { calls.push(["all", statement.sql, statement.values]); return { results: allRows }; };
      statement.first = async () => { calls.push(["first", statement.sql, statement.values]); return firstRows[firstIndex++] ?? null; };
      return statement;
    },
  };
  return { db, calls };
}

const row = { id: "m1", user_id: "u1", display_name: "Member", body: "Hello", created_at: "2026-12-13T10:00:00.000Z" };

test("lists newest messages in ascending display order and uses a stable cursor", async () => {
  const fake = fakeD1({ allRows: [row, { ...row, id: "m0" }] });
  const result = await new D1GlobalChatRepository(fake.db).listMessages({ after: null, afterId: "", limit: 50 });
  assert.deepEqual(result.map((item) => item.id), ["m0", "m1"]);
  assert.match(fake.calls[0][1], /ORDER BY created_at DESC,id DESC LIMIT \?/);

  const cursor = fakeD1({ allRows: [row] });
  await new D1GlobalChatRepository(cursor.db).listMessages({ after: row.created_at, afterId: "m0", limit: 10 });
  assert.match(cursor.calls[0][1], /created_at > \? OR \(created_at = \? AND id > \?\)/);
  assert.deepEqual(cursor.calls[0][2], [row.created_at, row.created_at, "m0", 10]);
});

test("rejects malformed or oversized chat cursors", async () => {
  const fake = fakeD1();
  const repo = new D1GlobalChatRepository(fake.db);
  await assert.rejects(repo.listMessages({ after: "not-a-date", afterId: "", limit: 10 }), /INVALID_GLOBAL_CHAT_CURSOR/);
  await assert.rejects(repo.listMessages({ after: null, afterId: "", limit: 51 }), /INVALID_GLOBAL_CHAT_CURSOR/);
  assert.equal(fake.calls.length, 0);
});

test("creates messages with atomic rolling-minute and daily limits", async () => {
  const fake = fakeD1({ firstRows: [row] });
  const result = await new D1GlobalChatRepository(fake.db).createMessage({
    id: "m1", userId: "u1", displayName: "Member", body: "Hello",
  });
  assert.equal(result.status, "created");
  assert.match(fake.calls[0][1], /INSERT INTO global_chat_messages/);
  assert.match(fake.calls[0][1], /datetime\('now','-1 minute'\)/);
  assert.match(fake.calls[0][1], /date\('now'\)/);
  assert.deepEqual(fake.calls[0][2], ["m1", "u1", "Member", "Hello", "u1", "u1"]);
});

test("returns rate-limit outcomes after a conditional insert is rejected", async () => {
  const recent = fakeD1({ runChanges: 0, firstRows: [{ recent_count: 8, daily_count: 20 }] });
  assert.deepEqual(await new D1GlobalChatRepository(recent.db).createMessage({
    id: "m1", userId: "u1", displayName: "Member", body: "Hello",
  }), { status: "rate_limited" });
  const daily = fakeD1({ runChanges: 0, firstRows: [{ recent_count: 2, daily_count: 100 }] });
  assert.deepEqual(await new D1GlobalChatRepository(daily.db).createMessage({
    id: "m1", userId: "u1", displayName: "Member", body: "Hello",
  }), { status: "daily_limit" });
});

test("rejects invalid messages before database writes", async () => {
  const fake = fakeD1();
  await assert.rejects(new D1GlobalChatRepository(fake.db).createMessage({
    id: "m1", userId: "u1", displayName: "Member", body: " ",
  }), /INVALID_GLOBAL_CHAT_MESSAGE/);
  assert.equal(fake.calls.length, 0);
});

test("reports only another user's message and relies on unique constraints for duplicates", async () => {
  const created = fakeD1({ runChanges: 1 });
  assert.equal(await new D1GlobalChatRepository(created.db).reportMessage("m1", "u2", "spam"), "created");
  assert.match(created.calls[0][1], /INSERT OR IGNORE INTO global_chat_reports/);
  assert.match(created.calls[0][1], /user_id<>\?/);

  const duplicate = fakeD1({ runChanges: 0, firstRows: [{ user_id: "u1" }] });
  assert.equal(await new D1GlobalChatRepository(duplicate.db).reportMessage("m1", "u2", "spam"), "already_reported");
  const own = fakeD1({ runChanges: 0, firstRows: [{ user_id: "u1" }] });
  assert.equal(await new D1GlobalChatRepository(own.db).reportMessage("m1", "u1", "spam"), "own_message");
  const missing = fakeD1({ runChanges: 0, firstRows: [null] });
  assert.equal(await new D1GlobalChatRepository(missing.db).reportMessage("missing", "u2", "spam"), "not_found");
});

test("rejects credential-like values from public chat before database writes", async () => {
  const fake = fakeD1();
  const repo = new D1GlobalChatRepository(fake.db);
  await assert.rejects(repo.createMessage({
    id: "m1", userId: "u1", displayName: "Member", body: "Authorization: Bearer abcdef123456",
  }), /INVALID_GLOBAL_CHAT_MESSAGE/);
  await assert.rejects(repo.createMessage({
    id: "m2", userId: "u1", displayName: "Member", body: "api_key=supersecret",
  }), /INVALID_GLOBAL_CHAT_MESSAGE/);
  assert.equal(fake.calls.length, 0);
});
