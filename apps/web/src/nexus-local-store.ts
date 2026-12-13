export type NexusFile = { path: string; content: string; updatedAt: number };
export type NexusSettings = {
  id: "desktop";
  wallpaper: "aurora" | "violet" | "ocean" | "sunset";
  windows: Array<{ id: "files" | "code" | "settings" | "system" | "browser" | "guide"; minimized: boolean; maximized: boolean }>;
  installedApps: string[];
};
const DB_NAME = "nexus-pc-local";
const DB_VERSION = 2;
const FILES = "files";
const SETTINGS = "settings";
const META = "meta";
const DEFAULT_SETTINGS: NexusSettings = { id: "desktop", wallpaper: "aurora", windows: [], installedApps: ["files", "code", "settings", "system", "browser", "guide"] };

function openDatabase(): Promise<IDBDatabase> {
  if (!("indexedDB" in window)) return Promise.reject(new Error("This browser does not support local IndexedDB storage."));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES, { keyPath: "path" });
      if (!db.objectStoreNames.contains(SETTINGS)) db.createObjectStore(SETTINGS, { keyPath: "id" });
      if (!db.objectStoreNames.contains(META)) {
        const meta = db.createObjectStore(META, { keyPath: "id" });
        if ((event as IDBVersionChangeEvent).oldVersion > 0) meta.put({ id: "workspace", initialized: true });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open local workspace storage."));
    request.onblocked = () => reject(new Error("Local storage upgrade is blocked by another NEXUS tab. Close older tabs and retry."));
  });
}
function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Local storage request failed."));
  });
}
function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Local storage transaction failed."));
    tx.onabort = () => reject(tx.error ?? new Error("Local storage transaction was cancelled."));
  });
}
export async function listFiles(): Promise<NexusFile[]> {
  const db = await openDatabase();
  try { return await requestResult(db.transaction(FILES, "readonly").objectStore(FILES).getAll()) as NexusFile[]; }
  finally { db.close(); }
}
export async function putFile(file: NexusFile): Promise<void> {
  await writeFiles([file], true);
}
export async function moveFile(sourcePath: string, targetPath: string): Promise<void> {
  const segments = targetPath.split("/");
  if (!targetPath || targetPath.length > 240 || segments.length > 8 || segments.some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(part)) || targetPath.includes("..")) {
    throw new Error("Choose a valid workspace file path.");
  }
  if (sourcePath === targetPath) return;
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FILES, "readwrite");
      const store = tx.objectStore(FILES);
      let failure: Error | null = null;
      const sourceRequest = store.get(sourcePath);
      sourceRequest.onsuccess = () => {
        const source = sourceRequest.result as NexusFile | undefined;
        if (!source) {
          failure = new Error("The file no longer exists.");
          tx.abort();
          return;
        }
        const all = store.getAll();
        all.onsuccess = () => {
          const current = all.result as NexusFile[];
          if (current.some(item => item.path === targetPath)) {
            failure = new Error("A file with this name already exists.");
            tx.abort();
            return;
          }
          const collision = current.find(item => item.path !== sourcePath &&
            (item.path.startsWith(targetPath + "/") || targetPath.startsWith(item.path + "/")));
          if (collision) {
            failure = new Error("File and folder names cannot collide.");
            tx.abort();
            return;
          }
          store.put({ ...source, path: targetPath, updatedAt: Date.now() });
          store.delete(sourcePath);
        };
        all.onerror = () => {
          failure = new Error("Could not validate the new file path.");
          tx.abort();
        };
      };
      sourceRequest.onerror = () => {
        failure = new Error("Could not read the file to rename.");
        tx.abort();
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("Could not rename this file."));
      tx.onerror = () => reject(failure ?? tx.error ?? new Error("Could not rename this file."));
    });
  } finally {
    db.close();
  }
}
export async function putFiles(files: NexusFile[]): Promise<void> {
  await writeFiles(files, false);
}
async function writeFiles(files: NexusFile[], allowOverwrite: boolean): Promise<void> {
  if (files.length === 0) return;
  const incomingPaths = new Set<string>();
  for (const file of files) {
    const segments = file.path.split("/");
    if (!file.path || file.path.length > 240 || segments.length > 8 || segments.some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(part)) || file.path.includes("..")) throw new Error("Choose a valid workspace file path.");
    if (file.content.length > 250000) throw new Error("A file cannot exceed 250,000 characters.");
    if (incomingPaths.has(file.path)) throw new Error("Import contains duplicate file paths.");
    incomingPaths.add(file.path);
  }
  for (const path of incomingPaths) {
    if ([...incomingPaths].some(other => other !== path && (other.startsWith(path + "/") || path.startsWith(other + "/")))) {
      throw new Error("File and folder names cannot collide.");
    }
  }
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FILES, "readwrite");
      const store = tx.objectStore(FILES);
      let failure: Error | null = null;
      const all = store.getAll();
      all.onsuccess = () => {
        const current = all.result as NexusFile[];
        for (const file of files) {
          const existingExact = current.some(item => item.path === file.path);
          const collision = current.find(item => item.path !== file.path &&
            (item.path.startsWith(file.path + "/") || file.path.startsWith(item.path + "/")));
          if (!allowOverwrite && existingExact) {
            failure = new Error("A file with this name already exists.");
            tx.abort();
            return;
          }
          if (collision) {
            failure = new Error("File and folder names cannot collide.");
            tx.abort();
            return;
          }
        }
        const currentPaths = new Set(current.map(item => item.path));
        const totalFiles = current.length + files.filter(file => !currentPaths.has(file.path)).length;
        const totalBytes = current.reduce((sum, item) => sum + new TextEncoder().encode(item.content).byteLength, 0)
          + files.reduce((sum, file) => {
            const existing = current.find(item => item.path === file.path);
            return sum - (existing ? new TextEncoder().encode(existing.content).byteLength : 0)
              + new TextEncoder().encode(file.content).byteLength;
          }, 0);
        if (totalFiles > 500) failure = new Error("A workspace cannot contain more than 500 files.");
        else if (totalBytes > 5_000_000) failure = new Error("Workspace content cannot exceed 5 MB.");
        if (failure) {
          tx.abort();
          return;
        }
        for (const file of files) store.put(file);
      };
      all.onerror = () => {
        failure = new Error("Could not validate workspace limits.");
        tx.abort();
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("Could not save imported files."));
      tx.onerror = () => reject(failure ?? tx.error ?? new Error("Could not save imported files."));
    });
  } finally {
    db.close();
  }
}
export async function deleteFile(path: string): Promise<void> {
  const db = await openDatabase();
  try {
    const tx = db.transaction(FILES, "readwrite");
    tx.objectStore(FILES).delete(path);
    await transactionDone(tx);
  } finally { db.close(); }
}
export async function deleteFiles(paths: string[]): Promise<void> {
  const uniquePaths = [...new Set(paths)];
  if (uniquePaths.length === 0) return;
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FILES, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Could not delete workspace files."));
      tx.onabort = () => reject(tx.error ?? new Error("Workspace deletion was cancelled."));
      const store = tx.objectStore(FILES);
      for (const path of uniquePaths) store.delete(path);
    });
  } finally {
    db.close();
  }
}
export async function replaceFiles(files: NexusFile[]): Promise<void> {
  // Enforce all workspace invariants at the persistence boundary as well as
  // in the UI. Callers must never be able to bypass backup/import limits.
  const safeFiles = validateWorkspaceFiles(files);
  const db = await openDatabase();
  try {
    const tx = db.transaction(FILES, "readwrite");
    const store = tx.objectStore(FILES);
    store.clear();
    for (const file of safeFiles) store.put(file);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Could not save imported workspace."));
      tx.onabort = () => reject(tx.error ?? new Error("Workspace import was cancelled."));
    });
  } finally { db.close(); }
}
export async function loadSettings(): Promise<NexusSettings> {
  const db = await openDatabase();
  try {
    const value = await requestResult(db.transaction(SETTINGS, "readonly").objectStore(SETTINGS).get("desktop")) as (Omit<NexusSettings, "windows"> & { windows?: unknown }) | undefined;
    if (!value || !["aurora", "violet", "ocean", "sunset"].includes(value.wallpaper)) return DEFAULT_SETTINGS;
    const validApps = ["files", "code", "settings", "system", "browser", "guide"];
    const windows = Array.isArray(value.windows) ? value.windows.flatMap(item => {
      if (typeof item === "string" && validApps.includes(item)) return [{ id: item as NexusSettings["windows"][number]["id"], minimized: false, maximized: false }];
      if (item && typeof item === "object" && validApps.includes((item as { id?: string }).id ?? "")) {
        const saved = item as { id: NexusSettings["windows"][number]["id"]; minimized?: unknown; maximized?: unknown };
        return [{ id: saved.id, minimized: saved.minimized === true, maximized: saved.maximized === true }];
      }
      return [];
    }) : [];
    return { ...DEFAULT_SETTINGS, ...value, windows };
  } finally { db.close(); }
}
export async function saveSettings(settings: NexusSettings): Promise<void> {
  const db = await openDatabase();
  try {
    const tx = db.transaction(SETTINGS, "readwrite");
    tx.objectStore(SETTINGS).put(settings);
    await transactionDone(tx);
  } finally { db.close(); }
}
export async function seedWorkspace(): Promise<NexusFile[]> {
  const now = Date.now();
  const starter: NexusFile[] = [
    { path: "hello.js", content: 'console.log("Hello from NEXUS!");\nconst platform = "your browser";\nconsole.log("Running locally in", platform);', updatedAt: now },
    { path: "README.md", content: "# My NEXUS workspace\n\nYour files are stored locally in this browser using IndexedDB.\n\nJavaScript runs in an opaque-origin sandbox, not a Linux terminal.", updatedAt: now },
  ];
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([FILES, META], "readwrite");
      const meta = tx.objectStore(META);
      const initialized = meta.get("workspace");
      initialized.onsuccess = () => {
        if (initialized.result?.initialized) return;
        const store = tx.objectStore(FILES);
        const existing = store.getAll();
        existing.onsuccess = () => {
          if (existing.result.length === 0) for (const file of starter) store.put(file);
          meta.put({ id: "workspace", initialized: true });
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Could not initialize the local workspace."));
      tx.onabort = () => reject(tx.error ?? new Error("Workspace initialization was cancelled."));
    });
  } finally { db.close(); }
  return listFiles();
}
function validateWorkspaceFiles(value: unknown): NexusFile[] {
  if (!Array.isArray(value)) throw new Error("Workspace files must be an array.");
  if (value.length > 500) throw new Error("Workspace contains more than 500 files.");

  const seen = new Set<string>();
  let totalBytes = 0;
  const files = value.map((item): NexusFile => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Workspace contains an invalid file entry.");
    }
    const file = item as Record<string, unknown>;
    const path = typeof file.path === "string" ? file.path : "";
    const content = typeof file.content === "string" ? file.content : null;
    const segments = path.split("/");
    if (!path || path.length > 240 || segments.length > 8 ||
      segments.some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(part)) ||
      path.startsWith("/") || path.includes("..")) {
      throw new Error("Workspace contains an unsafe file path.");
    }
    if (seen.has(path)) throw new Error("Workspace contains duplicate file paths.");
    for (const existing of seen) {
      if (existing.startsWith(path + "/") || path.startsWith(existing + "/")) {
        throw new Error("Workspace contains file and folder path collisions.");
      }
    }
    if (content === null || content.length > 250000) {
      throw new Error("A workspace file is too large or has invalid content.");
    }
    seen.add(path);
    totalBytes += new TextEncoder().encode(content).byteLength;
    const updatedAt = typeof file.updatedAt === "number" &&
      Number.isFinite(file.updatedAt) && file.updatedAt >= 0
      ? file.updatedAt
      : Date.now();
    return { path, content, updatedAt };
  });

  if (totalBytes > 5_000_000) throw new Error("Workspace content cannot exceed the 5 MB limit.");
  return files;
}

export function validateBackup(value: unknown): NexusFile[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Backup must be a NEXUS workspace JSON object.");
  }
  const backup = value as { format?: unknown; files?: unknown };
  if (backup.format !== "nexus-local-workspace-v1" || !Array.isArray(backup.files)) {
    throw new Error("Unsupported backup format.");
  }
  return validateWorkspaceFiles(backup.files);
}
