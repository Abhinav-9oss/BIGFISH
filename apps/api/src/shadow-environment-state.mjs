export const MAX_STATE_BYTES = 32 * 1024;
export const MAX_STATE_ITEMS = 100;
const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;
const SENSITIVE_KEY_PATTERN = /password|cookie|token|secret|authorization|credential|private.?key|api.?key|session/i;

export function isValidShadowStateKey(value) {
  return typeof value === "string" && KEY_PATTERN.test(value) && !SENSITIVE_KEY_PATTERN.test(value);
}

function containsSensitiveKey(value, depth = 0) {
  if (depth > 8) return true;
  if (Array.isArray(value)) return value.some((item) => containsSensitiveKey(item, depth + 1));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) =>
    SENSITIVE_KEY_PATTERN.test(key) || containsSensitiveKey(child, depth + 1));
}

function byteLength(value) {
  return new TextEncoder().encode(value).length;
}

export function serializeShadowState(value) {
  if (containsSensitiveKey(value)) return null;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || byteLength(serialized) > MAX_STATE_BYTES) return null;
    return serialized;
  } catch {
    return null;
  }
}
