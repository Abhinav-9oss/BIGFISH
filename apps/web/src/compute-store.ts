import { BrowserCheckpointAdapter } from "@bigfish/checkpoint-sdk";
export type CheckpointPhase = "claimed" | "result_ready";

export interface ExecutionCheckpoint {
  taskId: string;
  leaseToken: string;
  title: string;
  phase: CheckpointPhase;
  result?: string;
  savedAt: number;
}

const DATABASE = "bigfish-compute";
const STORE = "execution-checkpoints";
const VERSION = 1;
const browserCheckpointAdapter = new BrowserCheckpointAdapter();
const browserManifest = { schemaVersion: 1 as const, engineVersion: "1.1.0", adapterType: "browser" as const, adapterVersion: "1.0.0", taskId: null, stepId: null, sequence: 0, parentCheckpointId: null, createdAt: new Date(0).toISOString(), compatibility: {}, payloadSha256: "" };

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB is unavailable in this browser."));
      return;
    }
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "taskId" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open local compute storage."));
  });
}

async function transact<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore, resolve: (value: T) => void, reject: (reason: unknown) => void) => void,
): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    let value: T;
    let hasValue = false;
    action(transaction.objectStore(STORE), (result) => {
      value = result;
      hasValue = true;
    }, reject);
    transaction.oncomplete = () => {
      db.close();
      if (hasValue) resolve(value);
      else resolve(undefined as T);
    };
    transaction.onerror = () => { db.close(); reject(transaction.error); };
    transaction.onabort = () => { db.close(); reject(transaction.error || new Error("Local checkpoint transaction aborted.")); };
  });
}

export async function saveExecutionCheckpoint(
  checkpoint: Omit<ExecutionCheckpoint, "savedAt">,
): Promise<void> {
  await transact<void>("readwrite", (store, resolve, reject) => {
    const savedAt = Date.now();
    const portable = browserCheckpointAdapter.capture({ taskId: checkpoint.taskId, title: checkpoint.title, phase: checkpoint.phase, ...(checkpoint.result ? { result: checkpoint.result } : {}), savedAt });
    const request = store.put({ ...checkpoint, savedAt, portable });
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

export async function getExecutionCheckpoint(): Promise<ExecutionCheckpoint | null> {
  return transact<ExecutionCheckpoint | null>("readonly", (store, resolve, reject) => {
    const request = store.getAll();
    request.onsuccess = () => {
      const entries = request.result as Array<ExecutionCheckpoint & { portable?: unknown }>;
      const latest = entries.sort((a, b) => b.savedAt - a.savedAt)[0];
      if (!latest) { resolve(null); return; }
      if (!latest.portable) { resolve(latest); return; }
      const restored = browserCheckpointAdapter.restore(latest.portable, { manifest: browserManifest });
      resolve({ ...latest, taskId: restored.taskId, title: restored.title, phase: restored.phase, ...(restored.result ? { result: restored.result } : {}) });
    };
    request.onerror = () => reject(request.error);
  });
}

export async function clearExecutionCheckpoint(taskId: string): Promise<void> {
  await transact<void>("readwrite", (store, resolve, reject) => {
    const request = store.delete(taskId);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}
