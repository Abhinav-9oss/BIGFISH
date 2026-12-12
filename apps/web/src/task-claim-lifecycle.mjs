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
