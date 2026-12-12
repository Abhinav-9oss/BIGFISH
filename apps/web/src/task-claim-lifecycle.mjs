/**
 * Atomically claims the active task for one terminal operation and gates
 * queue polling until that operation has finished its server-side cleanup.
 * JavaScript runs this synchronously, so completion and failure cannot both
 * acquire the same lease or let the next task start during finalization.
 */
export function takeTaskClaim(claimRef, terminalOperationRef) {
  const claim = claimRef.current;
  claimRef.current = null;
  if (claim && terminalOperationRef) terminalOperationRef.current = true;
  return claim;
}

/** Release the queue gate after terminal cleanup has finished. */
export function releaseTaskTerminalOperation(terminalOperationRef) {
  terminalOperationRef.current = false;
}


/**
 * Create a browser session only for the task that requested it. If the task
 * stops while the create request is pending, close the late session instead
 * of attaching it to a subsequent task.
 */
export async function createBrowserSessionForClaim({ expectedClaim, claimRef, runningRef, createSession, closeSession }) {
  if (claimRef.current !== expectedClaim || !runningRef.current) {
    throw new Error("BROWSER_RUNTIME_STOPPED");
  }
  const sessionId = await createSession();
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("BROWSER_SESSION_CREATION_INVALID");
  }
  if (claimRef.current !== expectedClaim || !runningRef.current) {
    try {
      await closeSession(sessionId);
    } catch { /* browser-session expiry remains the cleanup fallback */ }
    throw new Error("BROWSER_RUNTIME_STOPPED");
  }
  return sessionId;
}

/** True only while the same task still owns the runtime. */
export function isCurrentTaskClaim({ expectedClaim, claimRef, runningRef }) {
  return claimRef.current === expectedClaim && runningRef.current === true;
}
