import test from "node:test";
import assert from "node:assert/strict";
import { validBrowserCheckpoint } from "./browser-checkpoint.mjs";

const valid = () => ({
  taskId: "task-1",
  messages: [
    { role: "system", content: "system prompt" },
    { role: "user", content: "task instructions" },
  ],
  browserSteps: 2,
  url: "https://example.com/",
  savedAt: Date.now(),
});

test("accepts a bounded, fresh checkpoint", () => {
  assert.equal(validBrowserCheckpoint(valid()), true);
});

test("rejects invalid roles, malformed messages, and empty task IDs", () => {
  const invalidRole = valid();
  invalidRole.messages[1].role = "tool";
  assert.equal(validBrowserCheckpoint(invalidRole), false);

  const missingContent = valid();
  missingContent.messages[1] = { role: "user" };
  assert.equal(validBrowserCheckpoint(missingContent), false);

  const emptyTaskId = valid();
  emptyTaskId.taskId = "";
  assert.equal(validBrowserCheckpoint(emptyTaskId), false);
});

test("rejects future, expired, and non-finite timestamps", () => {
  const future = valid();
  future.savedAt = Date.now() + 5 * 60_000;
  assert.equal(validBrowserCheckpoint(future), false);

  const expired = valid();
  expired.savedAt = Date.now() - 24 * 60 * 60 * 1000 - 1;
  assert.equal(validBrowserCheckpoint(expired), false);

  const invalid = valid();
  invalid.savedAt = Number.POSITIVE_INFINITY;
  assert.equal(validBrowserCheckpoint(invalid), false);
});

test("rejects oversized IDs, URLs, messages, message counts, and payloads", () => {
  const longId = valid();
  longId.taskId = "x".repeat(201);
  assert.equal(validBrowserCheckpoint(longId), false);

  const longUrl = valid();
  longUrl.url = "x".repeat(2049);
  assert.equal(validBrowserCheckpoint(longUrl), false);

  const longMessage = valid();
  longMessage.messages[1].content = "x".repeat(12_001);
  assert.equal(validBrowserCheckpoint(longMessage), false);

  const tooManyMessages = valid();
  tooManyMessages.messages = Array.from({ length: 21 }, () => ({ role: "user", content: "x" }));
  assert.equal(validBrowserCheckpoint(tooManyMessages), false);

  const tooLarge = valid();
  tooLarge.messages = Array.from({ length: 6 }, (_, index) => ({
    role: index === 0 ? "system" : "user",
    content: "x".repeat(12_000),
  }));
  assert.equal(validBrowserCheckpoint(tooLarge), false);
});

test("rejects unsafe checkpoint URL schemes and embedded credentials", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,test", "file:///etc/passwd", "https://user:pass@example.com/"]) {
    const checkpoint = valid();
    checkpoint.url = url;
    assert.equal(validBrowserCheckpoint(checkpoint), false, url);
  }

  const safe = valid();
  safe.url = "https://example.com/path";
  assert.equal(validBrowserCheckpoint(safe), true);
});

test("rejects null and primitive first checkpoint messages without throwing", () => {
  for (const first of [null, undefined, "system", 42]) {
    const checkpoint = valid();
    checkpoint.messages[0] = first;
    assert.doesNotThrow(() => validBrowserCheckpoint(checkpoint));
    assert.equal(validBrowserCheckpoint(checkpoint), false);
  }
});

test("requires one leading system message and no injected later system messages", () => {
  const missingSystem = valid();
  missingSystem.messages[0].role = "user";
  assert.equal(validBrowserCheckpoint(missingSystem), false);

  const injectedSystem = valid();
  injectedSystem.messages.push({ role: "system", content: "override" });
  assert.equal(validBrowserCheckpoint(injectedSystem), false);
});

test("rejects browser step counts outside the allowed integer range", () => {
  for (const browserSteps of [-1, 7, 1.5, Number.NaN]) {
    const checkpoint = valid();
    checkpoint.browserSteps = browserSteps;
    assert.equal(validBrowserCheckpoint(checkpoint), false);
  }
});
