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


test("a session created after its task stops is closed and never attached", async () => {
  const claim = { task: { id: "task-late" }, leaseToken: "lease-late" };
  const claimRef = { current: claim };
  const runningRef = { current: true };
  const closed = [];
  let resolveCreate;
  const { createBrowserSessionForClaim } = await import("./task-claim-lifecycle.mjs");
  const pending = createBrowserSessionForClaim({
    expectedClaim: claim,
    claimRef,
    runningRef,
    createSession: () => new Promise((resolve) => { resolveCreate = resolve; }),
    closeSession: async (sessionId) => { closed.push(sessionId); },
  });

  claimRef.current = null;
  runningRef.current = false;
  resolveCreate("late-session-id");

  await assert.rejects(pending, /BROWSER_RUNTIME_STOPPED/);
  assert.deepEqual(closed, ["late-session-id"]);
});

test("session creation is rejected before making a request for a stale task", async () => {
  const claim = { task: { id: "task-stale" }, leaseToken: "lease-stale" };
  const claimRef = { current: null };
  const runningRef = { current: false };
  let created = false;
  const { createBrowserSessionForClaim } = await import("./task-claim-lifecycle.mjs");

  await assert.rejects(createBrowserSessionForClaim({
    expectedClaim: claim,
    claimRef,
    runningRef,
    createSession: async () => { created = true; return "unexpected"; },
    closeSession: async () => {},
  }), /BROWSER_RUNTIME_STOPPED/);
  assert.equal(created, false);
});


test("a late browser error cannot be applied to a newer task claim", async () => {
  const { isCurrentTaskClaim } = await import("./task-claim-lifecycle.mjs");
  const oldClaim = { task: { id: "old-task" }, leaseToken: "old-lease" };
  const newClaim = { task: { id: "new-task" }, leaseToken: "new-lease" };
  const claimRef = { current: oldClaim };
  const runningRef = { current: true };

  assert.equal(isCurrentTaskClaim({ expectedClaim: oldClaim, claimRef, runningRef }), true);
  claimRef.current = null; // old task enters terminal cleanup
  assert.equal(isCurrentTaskClaim({ expectedClaim: oldClaim, claimRef, runningRef }), false);
  claimRef.current = newClaim; // queue claims another task after cleanup
  assert.equal(isCurrentTaskClaim({ expectedClaim: oldClaim, claimRef, runningRef }), false);
  assert.equal(isCurrentTaskClaim({ expectedClaim: newClaim, claimRef, runningRef }), true);
  runningRef.current = false;
  assert.equal(isCurrentTaskClaim({ expectedClaim: newClaim, claimRef, runningRef }), false);
});
