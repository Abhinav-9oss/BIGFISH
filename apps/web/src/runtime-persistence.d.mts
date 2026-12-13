export type RuntimeDevice = "webgpu" | "wasm";
export interface RuntimeSettings { autoResume: boolean; device: RuntimeDevice; }
export interface RuntimeCheckpoint { taskId: string; title: string; startedAt: string; state: "running" | "interrupted"; }
export function loadRuntimeSettings(): RuntimeSettings;
export function saveRuntimeSettings(settings: RuntimeSettings): boolean;
export function saveRuntimeCheckpoint(checkpoint: RuntimeCheckpoint): boolean;
export function loadRuntimeCheckpoint(): RuntimeCheckpoint | null;
export function markRuntimeInterrupted(): void;
export function clearRuntimeCheckpoint(): void;
