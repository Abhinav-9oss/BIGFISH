export function takeTaskClaim<T>(claimRef: { current: T | null }, terminalOperationRef?: { current: boolean }): T | null;
export function releaseTaskTerminalOperation(terminalOperationRef: { current: boolean }): void;
export function createBrowserSessionForClaim<T>(args: {
  expectedClaim: T;
  claimRef: { current: T | null };
  runningRef: { current: boolean };
  createSession: () => Promise<string>;
  closeSession: (sessionId: string) => Promise<unknown>;
}): Promise<string>;
export function isCurrentTaskClaim<T>(args: {
  expectedClaim: T;
  claimRef: { current: T | null };
  runningRef: { current: boolean };
}): boolean;
