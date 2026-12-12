import test from "node:test";
import assert from "node:assert/strict";
import { takeTaskClaim, releaseTaskTerminalOperation } from "./task-claim-lifecycle.mjs";

test("only the first terminal path can acquire an active task claim", () => {
  const claim = { task: { id: "task-1" }, leaseToken: "lease-1" };
  const ref = { current: claim };
  const terminal = { current: false };

  assert.equal(takeTaskClaim(ref, terminal), claim);
  assert.equal(ref.current, null);
  assert.equal(terminal.current, true);
  assert.equal(takeTaskClaim(ref, terminal), null);
  assert.equal(terminal.current, true);
  releaseTaskTerminalOperation(terminal);
  assert.equal(terminal.current, false);
});

test("taking an empty claim does not activate the terminal-operation gate", () => {
  const ref = { current: null };
  const terminal = { current: false };

  assert.equal(takeTaskClaim(ref, terminal), null);
  assert.equal(ref.current, null);
  assert.equal(terminal.current, false);
});

test("the queue gate stays active until terminal cleanup explicitly releases it", () => {
  const terminal = { current: false };
  terminal.current = true;
  assert.equal(terminal.current, true);
  releaseTaskTerminalOperation(terminal);
  assert.equal(terminal.current, false);
});
