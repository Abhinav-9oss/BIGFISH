import test from "node:test";
import assert from "node:assert/strict";
import {
  CHECKPOINT_ENGINE_VERSION,
  isCheckpointCompatible,
  isSafeCheckpointPayload,
  serializeCheckpointPayload,
  sha256Hex,
  validateCompatibility,
} from "../src/checkpoint-engine.ts";

test("accepts portable JSON checkpoint data", () => {
  assert.equal(isSafeCheckpointPayload({ url: "https://example.com", step: 3, done: false }), true);
  assert.notEqual(serializeCheckpointPayload({ step: 3 }), null);
});

test("rejects secrets and browser credentials", () => {
  for (const value of [
    { password: "no" },
    { browser: { cookies: [] } },
    { headers: { authorization: "Bearer x" } },
    { nested: [{ refreshToken: "x" }] },
    { apiKey: "x" },
    { token: "x" },
    { sessionToken: "x" },
  ]) assert.equal(serializeCheckpointPayload(value), null);
});

test("rejects non-JSON values, cycles, excessive depth and oversized payloads", () => {
  const cycle = {}; cycle.self = cycle;
  assert.equal(isSafeCheckpointPayload(cycle), false);
  assert.equal(isSafeCheckpointPayload({ fn: () => 1 }), false);
  let deep = {}; let cursor = deep;
  for (let i = 0; i < 15; i++) { cursor.next = {}; cursor = cursor.next; }
  assert.equal(isSafeCheckpointPayload(deep), false);
  assert.equal(serializeCheckpointPayload({ data: "x".repeat(50 * 1024) }), null);
});

test("computes stable SHA-256 digests", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("requires matching adapter and compatible major versions", () => {
  const manifest = {
    schemaVersion: 1, engineVersion: CHECKPOINT_ENGINE_VERSION, adapterType: "browser",
    adapterVersion: "2.3.0", taskId: null, stepId: "navigate", sequence: 1,
    parentCheckpointId: null, createdAt: "2026-12-12T00:00:00.000Z",
    compatibility: {}, payloadSha256: "a".repeat(64),
  };
  assert.equal(isCheckpointCompatible(manifest, { type: "browser", version: "2.9.1" }), true);
  assert.equal(isCheckpointCompatible(manifest, { type: "browser", version: "3.0.0" }), false);
  assert.equal(isCheckpointCompatible(manifest, { type: "terminal", version: "2.3.0" }), false);
});

test("accepts only documented compatibility metadata", () => {
  assert.deepEqual(validateCompatibility({ platform: "linux", requiredFeatures: ["playwright"] }), {
    platform: "linux", requiredFeatures: ["playwright"],
  });
  assert.equal(validateCompatibility({ token: "secret" }), null);
  assert.equal(validateCompatibility({ requiredFeatures: ["x".repeat(61)] }), null);
});
