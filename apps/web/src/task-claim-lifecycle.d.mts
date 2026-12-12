export function takeTaskClaim<T>(claimRef: { current: T | null }, terminalOperationRef?: { current: boolean }): T | null;
export function releaseTaskTerminalOperation(terminalOperationRef: { current: boolean }): void;
