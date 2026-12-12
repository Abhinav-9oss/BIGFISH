export const CHECKPOINT_ENGINE_VERSION = "1.0.0";
export const CHECKPOINT_SCHEMA_VERSION = 1;
export const MAX_CHECKPOINT_BYTES = 48 * 1024;
export const MAX_CHECKPOINT_DEPTH = 12;

export const CHECKPOINT_ADAPTER_TYPES = [
  "workflow", "agent", "ai-context", "browser", "terminal", "script", "file", "runtime",
] as const;
export type CheckpointAdapterType = typeof CHECKPOINT_ADAPTER_TYPES[number];

export interface CheckpointCompatibility {
  runtime?: string;
  runtimeVersion?: string;
  platform?: string;
  architecture?: string;
  modelId?: string;
  modelFormat?: string;
  requiredFeatures?: string[];
}

export interface CheckpointManifest {
  schemaVersion: 1;
  engineVersion: string;
  adapterType: CheckpointAdapterType;
  adapterVersion: string;
  taskId: string | null;
  stepId: string | null;
  sequence: number;
  parentCheckpointId: string | null;
  createdAt: string;
  compatibility: CheckpointCompatibility;
  payloadSha256: string;
}

export interface CheckpointAdapter<TState = unknown, TRestored = unknown> {
  readonly type: CheckpointAdapterType;
  readonly version: string;
  capture(context: { taskId?: string; stepId?: string }): Promise<TState>;
  restore(state: TState, context: { manifest: CheckpointManifest }): Promise<TRestored>;
  verify?(state: TState): Promise<boolean>;
}

export interface CheckpointRecord {
  id: string;
  manifest: CheckpointManifest;
  payload: unknown;
}

const SENSITIVE_KEY = /password|cookie|set-cookie|access.?token|refresh.?token|authorization|secret|credential|private.?key|api.?key|session.?id/i;
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function isCheckpointAdapterType(value: unknown): value is CheckpointAdapterType {
  return typeof value === "string" && (CHECKPOINT_ADAPTER_TYPES as readonly string[]).includes(value);
}

export function isSafeCheckpointPayload(value: unknown, depth = 0, seen = new Set<object>()): boolean {
  if (depth > MAX_CHECKPOINT_DEPTH) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.every((item) => isSafeCheckpointPayload(item, depth + 1, seen));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.entries(value as Record<string, unknown>).every(([key, child]) =>
    !SENSITIVE_KEY.test(key) && isSafeCheckpointPayload(child, depth + 1, seen));
}

export function serializeCheckpointPayload(value: unknown): string | null {
  if (!isSafeCheckpointPayload(value)) return null;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || new TextEncoder().encode(serialized).byteLength > MAX_CHECKPOINT_BYTES) return null;
    return serialized;
  } catch {
    return null;
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function isValidCheckpointId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID.test(value);
}

export function isValidSemver(value: unknown): value is string {
  return typeof value === "string" && VERSION.test(value);
}

export function isCheckpointCompatible(
  manifest: CheckpointManifest,
  adapter: Pick<CheckpointAdapter, "type" | "version">,
  engineVersion = CHECKPOINT_ENGINE_VERSION,
): boolean {
  if (manifest.schemaVersion !== CHECKPOINT_SCHEMA_VERSION || manifest.adapterType !== adapter.type) return false;
  const checkpointMajor = Number(manifest.adapterVersion.split(".")[0]);
  const adapterMajor = Number(adapter.version.split(".")[0]);
  const engineMajor = Number(engineVersion.split(".")[0]);
  return Number.isInteger(checkpointMajor) && checkpointMajor === adapterMajor
    && Number(manifest.engineVersion.split(".")[0]) === engineMajor;
}

export function validateCompatibility(value: unknown): CheckpointCompatibility | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const allowed = ["runtime", "runtimeVersion", "platform", "architecture", "modelId", "modelFormat", "requiredFeatures"];
  if (Object.keys(input).some((key) => !allowed.includes(key))) return null;
  const result: CheckpointCompatibility = {};
  for (const key of allowed.filter((key) => key !== "requiredFeatures")) {
    const entry = input[key];
    if (entry !== undefined) {
      if (typeof entry !== "string" || entry.length > 120 || SENSITIVE_KEY.test(key)) return null;
      (result as Record<string, unknown>)[key] = entry;
    }
  }
  if (input.requiredFeatures !== undefined) {
    if (!Array.isArray(input.requiredFeatures) || input.requiredFeatures.length > 20
      || !input.requiredFeatures.every((item) => typeof item === "string" && /^[a-z0-9._-]{1,60}$/i.test(item))) return null;
    result.requiredFeatures = input.requiredFeatures as string[];
  }
  return result;
}
