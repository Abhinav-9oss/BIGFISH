/**
 * Atomically claims the active task for one terminal operation.
 * JavaScript runs this synchronously, so completion and failure cannot both
 * acquire the same lease when their callbacks race.
 */
export function takeTaskClaim(claimRef) {
  const claim = claimRef.current;
  claimRef.current = null;
  return claim;
}
