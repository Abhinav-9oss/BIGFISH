export type RuntimeDevice = "webgpu" | "wasm";

export interface RuntimeSettings {
  autoResume: boolean;
  device: RuntimeDevice;
}

export interface RuntimeCheckpoint {
  taskId: string;
  title: string;
  startedAt: string;
  state: "running" | "interrupted";
}

const SETTINGS_KEY = "bigfish.runtime.settings.v1";
const CHECKPOINT_KEY = "bigfish.runtime.checkpoint.v1";
const DEFAULT_SETTINGS: RuntimeSettings = { autoResume: false, device: "webgpu" };

function readJson<T>(key: string): T | null {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) as T : null;
  } catch { return null; }
}

function writeJson<T>(key: string, value: T): boolean {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}

/** Stores a local runtime preference; never stores auth tokens or secrets. */
export function loadRuntimeSettings(): RuntimeSettings {
  const value = readJson<Partial<RuntimeSettings>>(SETTINGS_KEY);
  return { autoResume: value?.autoResume === true, device: value?.device === "wasm" ? "wasm" : DEFAULT_SETTINGS.device };
}

export function saveRuntimeSettings(settings: RuntimeSettings): boolean {
  return writeJson(SETTINGS_KEY, settings);
}

/** Task payloads/results stay in BIGFISH authenticated durable task storage. */
export function saveRuntimeCheckpoint(checkpoint: RuntimeCheckpoint): boolean {
  return writeJson(CHECKPOINT_KEY, checkpoint);
}

export function loadRuntimeCheckpoint(): RuntimeCheckpoint | null {
  const value = readJson<RuntimeCheckpoint>(CHECKPOINT_KEY);
  if (!value || typeof value.taskId !== "string" || typeof value.title !== "string") return null;
  if (value.state !== "running" && value.state !== "interrupted") return null;
  return value;
}

export function markRuntimeInterrupted(): void {
  const checkpoint = loadRuntimeCheckpoint();
  if (checkpoint) writeJson(CHECKPOINT_KEY, { ...checkpoint, state: "interrupted" });
}

export function clearRuntimeCheckpoint(): void {
  try { localStorage.removeItem(CHECKPOINT_KEY); } catch { /* storage may be unavailable */ }
}
