const SETTINGS_KEY = "bigfish.runtime.settings.v1";
const CHECKPOINT_KEY = "bigfish.runtime.checkpoint.v1";
const DEFAULT_SETTINGS = Object.freeze({ autoResume: false, device: "webgpu" });

function readJson(key) {
  try {
    const value = globalThis.localStorage?.getItem(key);
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function writeJson(key, value) {
  try {
    if (!globalThis.localStorage) return false;
    globalThis.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Stores only a preference, never authentication or provider credentials. */
export function loadRuntimeSettings() {
  const value = readJson(SETTINGS_KEY);
  return {
    autoResume: value?.autoResume === true,
    device: value?.device === "wasm" ? "wasm" : DEFAULT_SETTINGS.device,
  };
}

export function saveRuntimeSettings(settings) {
  if (!settings || typeof settings !== "object") return false;
  return writeJson(SETTINGS_KEY, {
    autoResume: settings.autoResume === true,
    device: settings.device === "wasm" ? "wasm" : "webgpu",
  });
}

/** Persist only bounded task metadata; task inputs/results remain in D1. */
export function saveRuntimeCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint !== "object") return false;
  const { taskId, title, startedAt, state } = checkpoint;
  if (typeof taskId !== "string" || !taskId || taskId.length > 80) return false;
  if (typeof title !== "string" || title.length > 160) return false;
  if (typeof startedAt !== "string" || startedAt.length > 40 || !Number.isFinite(Date.parse(startedAt))) return false;
  if (state !== "running" && state !== "interrupted") return false;
  return writeJson(CHECKPOINT_KEY, { taskId, title, startedAt, state });
}

export function loadRuntimeCheckpoint() {
  const value = readJson(CHECKPOINT_KEY);
  if (!value || typeof value.taskId !== "string" || !value.taskId || value.taskId.length > 80) return null;
  if (typeof value.title !== "string" || value.title.length > 160) return null;
  if (typeof value.startedAt !== "string" || value.startedAt.length > 40 || !Number.isFinite(Date.parse(value.startedAt))) return null;
  if (value.state !== "running" && value.state !== "interrupted") return null;
  return { taskId: value.taskId, title: value.title, startedAt: value.startedAt, state: value.state };
}

export function markRuntimeInterrupted() {
  const checkpoint = loadRuntimeCheckpoint();
  if (checkpoint) writeJson(CHECKPOINT_KEY, { ...checkpoint, state: "interrupted" });
}

export function clearRuntimeCheckpoint() {
  try {
    globalThis.localStorage?.removeItem(CHECKPOINT_KEY);
  } catch {
    // Storage can be unavailable or evicted.
  }
}
