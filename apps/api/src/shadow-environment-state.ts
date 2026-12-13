export const MAX_STATE_BYTES = 32 * 1024;
export const MAX_STATE_ITEMS = 100;
const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;
const SENSITIVE_KEY_PATTERN = /password|cookie|token|secret|authorization|credential|private.?key|api.?key|session/i;

export function isValidShadowStateKey(value: unknown): value is string {
  return typeof value === "string" && KEY_PATTERN.test(value) && !SENSITIVE_KEY_PATTERN.test(value);
}

function containsSensitiveKey(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (Array.isArray(value)) return value.some((item) => containsSensitiveKey(item, depth + 1));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([key, child]) =>
    SENSITIVE_KEY_PATTERN.test(key) || containsSensitiveKey(child, depth + 1));
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function serializeShadowState(value: unknown): string | null {
  try {
    if (containsSensitiveKey(value)) return null;
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || byteLength(serialized) > MAX_STATE_BYTES) return null;
    return serialized;
  } catch {
    return null;
  }
}
