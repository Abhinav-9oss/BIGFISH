import test from "node:test";
import assert from "node:assert/strict";
import { isValidShadowStateKey, serializeShadowState } from "../dist/shadow-environments.js";

test("shadow state keys are bounded and path-safe",()=>{
  assert.equal(isValidShadowStateKey("workspace.checkpoint:v1"),true);
  assert.equal(isValidShadowStateKey("../cookies"),false);
  assert.equal(isValidShadowStateKey(""),false);
  assert.equal(isValidShadowStateKey("x".repeat(81)),false);
});

test("shadow state serialization accepts JSON and enforces the byte limit",()=>{
  assert.equal(serializeShadowState({progress:3}),"{\"progress\":3}");
  assert.equal(serializeShadowState(undefined),null);
  assert.equal(serializeShadowState("x".repeat(32768)),null);
});
