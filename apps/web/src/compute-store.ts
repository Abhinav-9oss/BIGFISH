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
    const request = store.put({ ...checkpoint, savedAt: Date.now() });
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

export async function getExecutionCheckpoint(): Promise<ExecutionCheckpoint | null> {
  return transact<ExecutionCheckpoint | null>("readonly", (store, resolve, reject) => {
    const request = store.getAll();
    request.onsuccess = () => {
      const entries = request.result as ExecutionCheckpoint[];
      resolve(entries.sort((a, b) => b.savedAt - a.savedAt)[0] ?? null);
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
