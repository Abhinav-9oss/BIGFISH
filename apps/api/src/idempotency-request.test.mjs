import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, hashIdempotencyRequest, parseIdempotencyResponse } from "../.test-dist/idempotency-request.js";

test("canonical JSON sorts object keys recursively while preserving array order", () => {
  assert.equal(canonicalJson({ z: 1, nested: { b: 2, a: 3 } }), '{"nested":{"a":3,"b":2},"z":1}');
  assert.equal(canonicalJson([2, 1]), "[2,1]");
});

test("canonical JSON preserves prototype-named keys without prototype mutation", () => {
  const value = JSON.parse('{"__proto__":{"admin":true},"constructor":{"prototype":{"x":1}}}');
  assert.equal(canonicalJson(value), '{"__proto__":{"admin":true},"constructor":{"prototype":{"x":1}}}');
});

test("canonical JSON rejects non-JSON values and excessive nesting", () => {
  assert.throws(() => canonicalJson({ value: Number.NaN }), /IDEMPOTENCY_BODY_INVALID/);
  assert.throws(() => canonicalJson({ value: undefined }), /IDEMPOTENCY_BODY_INVALID/);
  let nested = {};
  for (let i = 0; i < 22; i += 1) nested = { child: nested };
  assert.throws(() => canonicalJson(nested), /IDEMPOTENCY_BODY_TOO_COMPLEX/);
});

test("request hashes are stable and bound to workspace, user, route and body", async () => {
  const base = {
    method: "post", path: "/v1/intelligence/requests", workspaceId: "workspace-1",
    userId: "user-1", body: { messages: [{ role: "user", content: "hello" }], taskType: "chat" },
  };
  const reordered = {
    ...base, body: { taskType: "chat", messages: [{ content: "hello", role: "user" }] },
  };
  const first = await hashIdempotencyRequest(base);
  assert.equal(first, await hashIdempotencyRequest(reordered));
  assert.notEqual(first, await hashIdempotencyRequest({ ...base, userId: "user-2" }));
  assert.notEqual(first, await hashIdempotencyRequest({ ...base, workspaceId: "workspace-2" }));
  assert.notEqual(first, await hashIdempotencyRequest({ ...base, path: "/v1/tasks" }));
  assert.match(first, /^[a-f0-9]{64}$/);
});

test("replay decoder accepts only successful JSON object envelopes", () => {
  assert.deepEqual(parseIdempotencyResponse('{"status":202,"body":{"requestId":"task-1"}}'), {
    status: 202, body: { requestId: "task-1" },
  });
  assert.equal(parseIdempotencyResponse("not-json"), null);
  assert.equal(parseIdempotencyResponse('{"status":503,"body":{"error":"failed"}}'), null);
  assert.equal(parseIdempotencyResponse('{"status":200,"body":[]}'), null);
  assert.equal(parseIdempotencyResponse('{"status":200,"body":null}'), null);
});
