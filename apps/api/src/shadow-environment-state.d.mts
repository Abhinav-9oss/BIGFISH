export const MAX_STATE_BYTES: number;
export const MAX_STATE_ITEMS: number;
export function isValidShadowStateKey(value: unknown): value is string;
export function serializeShadowState(value: unknown): string | null;
