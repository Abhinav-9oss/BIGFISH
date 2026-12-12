import test from "node:test";
import assert from "node:assert/strict";
import { takeTaskClaim } from "./task-claim-lifecycle.mjs";

test("only the first terminal path can acquire an active task claim", () => {
  const claim = { task: { id: "task-1" }, leaseToken: "lease-1" };
  const ref = { current: claim };

  assert.equal(takeTaskClaim(ref), claim);
  assert.equal(ref.current, null);
  assert.equal(takeTaskClaim(ref), null);
});

test("taking an empty claim is safe and remains empty", () => {
  const ref = { current: null };

  assert.equal(takeTaskClaim(ref), null);
  assert.equal(ref.current, null);
});
