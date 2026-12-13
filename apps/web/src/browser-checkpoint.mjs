const CHECKPOINT_DB = "bigfish-browser-checkpoints";
const CHECKPOINT_STORE = "tasks";
const CHECKPOINT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHECKPOINT_MAX_BYTES = 64 * 1024;
const MAX_BROWSER_STEPS = 6;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 12_000;
const MAX_TASK_ID_CHARS = 200;
const MAX_URL_CHARS = 2048;

/** @param {unknown} value */
export function validBrowserCheckpoint(value) {
  if (!value || typeof value !== "object") return false;
  const item = /** @type {Record<string, unknown>} */ (value);
  if (typeof item.taskId !== "string" || typeof item.url !== "string"
      || typeof item.browserSteps !== "number" || !Number.isInteger(item.browserSteps)
      || item.browserSteps < 0 || item.browserSteps > MAX_BROWSER_STEPS
      || typeof item.savedAt !== "number" || !Array.isArray(item.messages)
      || item.messages.length < 2 || item.messages.length > MAX_MESSAGES) return false;
  const firstMessageValue = item.messages[0];
  if (!firstMessageValue || typeof firstMessageValue !== "object") return false;
  const firstMessage = /** @type {Record<string, unknown>} */ (firstMessageValue);
  if (firstMessage.role !== "system") return false;
  if (!item.messages.slice(1).every((message) => message && typeof message === "object"
      && ["user", "assistant"].includes(/** @type {Record<string, unknown>} */ (message).role)
      && typeof /** @type {Record<string, unknown>} */ (message).content === "string"
      && /** @type {string} */ (/** @type {Record<string, unknown>} */ (message).content).length <= MAX_MESSAGE_CHARS)
      || typeof firstMessage.content !== "string"
      || firstMessage.content.length > MAX_MESSAGE_CHARS) return false;
  const now = Date.now();
  if (!Number.isFinite(item.savedAt) || item.savedAt > now + 60_000
      || now - item.savedAt > CHECKPOINT_MAX_AGE_MS) return false;
  if (item.taskId.length === 0 || item.taskId.length > MAX_TASK_ID_CHARS || item.url.length > MAX_URL_CHARS) return false;
  if (item.url !== "") {
    try {
      const url = new URL(item.url);
      if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password) return false;
    } catch {
      return false;
    }
  }
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength <= CHECKPOINT_MAX_BYTES;
  } catch {
    return false;
  }
}

/** @returns {Promise<IDBDatabase | null>} */
function openCheckpointDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(CHECKPOINT_DB, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(CHECKPOINT_STORE)) {
          request.result.createObjectStore(CHECKPOINT_STORE, { keyPath: "taskId" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function pruneInvalidCheckpoints(db) {
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(CHECKPOINT_STORE, "readwrite");
      const request = tx.objectStore(CHECKPOINT_STORE).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (!validBrowserCheckpoint(cursor.value)) cursor.delete();
        cursor.continue();
      };
      request.onerror = () => resolve();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** @param {string} taskId */
export async function loadBrowserCheckpoint(taskId) {
  const db = await openCheckpointDb();
  if (!db) return null;
  try {
    await pruneInvalidCheckpoints(db);
    const value = await new Promise((resolve) => {
      const request = db.transaction(CHECKPOINT_STORE, "readonly").objectStore(CHECKPOINT_STORE).get(taskId);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    if (!validBrowserCheckpoint(value) || value.taskId !== taskId) return null;
    return value;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** @param {{taskId:string,messages:Array<{role:string,content:string}>,browserSteps:number,url:string,savedAt:number}} checkpoint */
export async function saveBrowserCheckpoint(checkpoint) {
  const db = await openCheckpointDb();
  if (!db) return;
  try {
    const bounded = {
      ...checkpoint,
      url: checkpoint.url.slice(0, MAX_URL_CHARS),
      messages: checkpoint.messages.slice(-MAX_MESSAGES).map((message) => ({
        role: message.role,
        content: message.content.slice(0, MAX_MESSAGE_CHARS),
      })),
    };
    if (!validBrowserCheckpoint(bounded)) return;
    await new Promise((resolve) => {
      const tx = db.transaction(CHECKPOINT_STORE, "readwrite");
      tx.objectStore(CHECKPOINT_STORE).put(bounded);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Checkpoint storage is best-effort; task execution must continue.
  } finally {
    db.close();
  }
}

/** @param {string} taskId */
export async function deleteBrowserCheckpoint(taskId) {
  const db = await openCheckpointDb();
  if (!db) return;
  try {
    await new Promise((resolve) => {
      const tx = db.transaction(CHECKPOINT_STORE, "readwrite");
      tx.objectStore(CHECKPOINT_STORE).delete(taskId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Expired checkpoints are ignored on the next read.
  } finally {
    db.close();
  }
}
