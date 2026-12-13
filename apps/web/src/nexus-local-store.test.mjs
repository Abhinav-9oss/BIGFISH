import assert from "node:assert/strict";
import { test } from "node:test";
import { replaceFiles, validateBackup } from "./nexus-local-store.ts";

const backup = files => ({ format: "nexus-local-workspace-v1", files });

test("validates a bounded workspace backup and normalizes invalid timestamps", () => {
  const result = validateBackup(backup([
    { path: "src/main.js", content: "console.log('ok')", updatedAt: 123 },
    { path: "README.md", content: "# Workspace", updatedAt: Number.NaN },
  ]));
  assert.equal(result.length, 2);
  assert.equal(result[0].updatedAt, 123);
  assert.ok(Number.isFinite(result[1].updatedAt));
  assert.ok(result[1].updatedAt > 0);
});

test("rejects malformed backup envelopes and entries", () => {
  for (const value of [null, [], "backup", { format: "wrong", files: [] }, backup([null]), backup(["file"])]) {
    assert.throws(() => validateBackup(value));
  }
});

test("rejects unsafe paths, duplicates, and file-folder collisions", () => {
  for (const files of [
    [{ path: "../secret.txt", content: "x" }],
    [{ path: "/root.txt", content: "x" }],
    [{ path: "src//main.js", content: "x" }],
    [{ path: "same.txt", content: "a" }, { path: "same.txt", content: "b" }],
    [{ path: "project", content: "file" }, { path: "project/main.js", content: "x" }],
    [{ path: "project/main.js", content: "x" }, { path: "project", content: "file" }],
  ]) {
    assert.throws(() => validateBackup(backup(files)));
  }
});

test("rejects file count, per-file size, and aggregate byte limits", () => {
  assert.throws(() => validateBackup(backup(
    Array.from({ length: 501 }, (_, i) => ({ path: `f${i}.txt`, content: "" })),
  )), /500 files/);

  assert.throws(() => validateBackup(backup([
    { path: "large.txt", content: "x".repeat(250001) },
  ])), /too large/);

  assert.throws(() => validateBackup(backup(
    Array.from({ length: 21 }, (_, i) => ({ path: `f${i}.txt`, content: "x".repeat(250000) })),
  )), /5 MB/);
});

test("storage restore enforces validation before opening IndexedDB", async () => {
  await assert.rejects(
    replaceFiles([{ path: "../../outside.txt", content: "not safe", updatedAt: Date.now() }]),
    /unsafe file path/,
  );
  await assert.rejects(
    replaceFiles([{ path: "oversized.txt", content: "x".repeat(250001), updatedAt: Date.now() }]),
    /too large/,
  );
});
