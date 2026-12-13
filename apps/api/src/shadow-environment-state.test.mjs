import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_STATE_BYTES,
  MAX_STATE_ITEMS,
  isValidShadowStateKey,
  serializeShadowState,
} from "../.test-dist/shadow-environment-state.js";

test("shadow state keys are bounded and reject credential-like names", () => {
  assert.equal(isValidShadowStateKey("profile.preferences"), true);
  assert.equal(isValidShadowStateKey("workspace:theme"), true);
  for (const key of ["password", "session", "cookie", "accessToken", "apiKey", "private-key", "authorization"]) {
    assert.equal(isValidShadowStateKey(key), false, key);
  }
  assert.equal(isValidShadowStateKey("x".repeat(81)), false);
  assert.equal(isValidShadowStateKey("../escape"), false);
});

test("shadow state serialization rejects nested credential-like fields", () => {
  assert.equal(serializeShadowState({ profile: { displayName: "Abhinav" } }), '{"profile":{"displayName":"Abhinav"}}');
  assert.equal(serializeShadowState({ auth: { accessToken: "secret" } }), null);
  assert.equal(serializeShadowState([{ nested: { sessionCookie: "secret" } }]), null);
});

test("shadow state serialization enforces byte and depth bounds", () => {
  assert.equal(MAX_STATE_BYTES, 32768);
  assert.equal(MAX_STATE_ITEMS, 100);
  assert.notEqual(serializeShadowState("a".repeat(32766)), null);
  assert.equal(serializeShadowState("a".repeat(32767)), null);
  assert.notEqual(serializeShadowState("é".repeat(16383)), null);
  assert.equal(serializeShadowState("é".repeat(16384)), null);
  let deep = {};
  let cursor = deep;
  for (let i = 0; i < 10; i += 1) { cursor.child = {}; cursor = cursor.child; }
  assert.equal(serializeShadowState(deep), null);
  const cyclic = {}; cyclic.self = cyclic;
  assert.equal(serializeShadowState(cyclic), null);
  assert.equal(serializeShadowState(undefined), null);
});
