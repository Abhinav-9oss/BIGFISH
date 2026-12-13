import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Globe2 } from "lucide-react";
import NexusBrowserApp from "./NexusBrowserApp";

const NEXUS_API_BASE = ((import.meta.env.VITE_API_BASE_URL as string | undefined) || "http://127.0.0.1:8787").replace(/\/$/, "");
const NEXUS_AUTHCORE_URL = "https://authcore.qurix-ai.workers.dev/";
import { AppWindow, Code2, FilePlus2, FileText, Folder, FolderPlus, HardDrive, LayoutGrid, Maximize2, Minus, Monitor, Play, Save, Settings2, Square, Trash2, Upload, Download, X } from "lucide-react";
import { deleteFile, loadSettings, moveFile, putFile, putFiles, replaceFiles, saveSettings, seedWorkspace, validateBackup, type NexusFile, type NexusSettings } from "./nexus-local-store";

type AppId = "files" | "code" | "settings" | "system" | "browser";
type WindowState = { id: AppId; minimized: boolean; maximized: boolean; z: number };
const APP_INFO: Record<AppId, { title: string; icon: typeof Folder; description: string }> = {
  files: { title: "File Manager", icon: Folder, description: "Manage files stored on this device" },
  code: { title: "Code Studio", icon: Code2, description: "Edit and run JavaScript locally" },
  settings: { title: "Settings", icon: Settings2, description: "Personalize and back up NEXUS" },
  system: { title: "System", icon: Monitor, description: "Local runtime and storage information" },
  browser: { title: "NEXUS Browser", icon: Globe2, description: "Open websites inside your NEXUS PC" },
};
const DEFAULT_SETTINGS: NexusSettings = { id: "desktop", wallpaper: "aurora", windows: [], installedApps: ["files", "code", "settings", "system"] };
const validPath = (path: string) => path.length > 0 && path.length <= 240 && !path.startsWith("/") && !path.includes("..") && path.split("/").length <= 8 && path.split("/").every(part => /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(part));
const bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const MAX_BACKUP_BYTES = 32_000_000;

export default function NexusPCApp() {
  const [files, setFiles] = useState<NexusFile[]>([]);
  const [settings, setSettings] = useState<NexusSettings>(DEFAULT_SETTINGS);
  const [windows, setWindows] = useState<WindowState[]>([]);
  const [active, setActive] = useState<AppId | null>(null);
  const [startOpen, setStartOpen] = useState(false);
  const [selectedPath, setSelectedPath] = useState("hello.js");
  const [source, setSource] = useState('console.log("Hello from NEXUS!");');
  const draftsRef = useRef<Record<string, string>>({});
  const [output, setOutput] = useState<string[]>(["NEXUS local JavaScript sandbox ready."]);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("Starting local workspace…");
  const [storageReady, setStorageReady] = useState(false);
  const [error, setError] = useState("");
  const [clock, setClock] = useState(() => new Date());
  const [authToken, setAuthToken] = useState("");
  const [authStatus, setAuthStatus] = useState<"checking" | "signed-out" | "ready" | "forbidden" | "error">("checking");
  const [authUserId, setAuthUserId] = useState("");
  const executorRef = useRef<HTMLIFrameElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const zRef = useRef(10);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const importInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const returnedToken = hash.get("authcore_token");
    const returnedState = hash.get("state");
    if (returnedToken) {
      const expectedState = sessionStorage.getItem("nexus.authState");
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      if (!returnedState || returnedState !== expectedState) {
        sessionStorage.removeItem("nexus.authState");
        setAuthStatus("error");
        return;
      }
      sessionStorage.removeItem("nexus.authState");
      sessionStorage.setItem("nexus.authToken", returnedToken);
      setAuthToken(returnedToken);
      return;
    }
    const stored = sessionStorage.getItem("nexus.authToken") || "";
    if (stored) setAuthToken(stored);
    else setAuthStatus("signed-out");
  }, []);

  useEffect(() => {
    if (!authToken) return;
    const controller = new AbortController();
    const headers = { Authorization: "Bearer " + authToken };
    fetch(NEXUS_API_BASE + "/v1/session", { method: "POST", headers, signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error("NEXUS sign-in could not be verified.");
        return fetch(NEXUS_API_BASE + "/v1/session", { headers, signal: controller.signal });
      })
      .then(async response => {
        if (!response.ok) throw new Error("NEXUS workspace session is unavailable.");
        return response.json();
      })
      .then(data => {
        if (controller.signal.aborted) return;
        const role = data.workspace?.role;
        setAuthUserId(String(data.user?.id || ""));
        setAuthStatus(role === "owner" || role === "admin" ? "ready" : "forbidden");
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        sessionStorage.removeItem("nexus.authToken");
        setAuthToken("");
        setAuthStatus("signed-out");
      });
    return () => controller.abort();
  }, [authToken]);

  const startBrowserSignIn = () => {
    const state = Array.from(crypto.getRandomValues(new Uint8Array(24)), value => value.toString(16).padStart(2, "0")).join("");
    sessionStorage.setItem("nexus.authState", state);
    const target = new URL(NEXUS_AUTHCORE_URL);
    target.searchParams.set("app", "bigfish");
    target.searchParams.set("returnTo", window.location.origin + "/nexus.html");
    target.searchParams.set("state", state);
    window.location.assign(target.toString());
  };

  useEffect(() => {
    let alive = true;
    Promise.all([seedWorkspace(), loadSettings()]).then(([savedFiles, savedSettings]) => {
      if (!alive) return;
      setFiles(savedFiles);
      setSettings(savedSettings);
      setWindows(savedSettings.windows.map((item, index) => ({ ...item, z: 10 + index })));
      zRef.current = 10 + savedSettings.windows.length;
      const first = savedFiles.find(file => file.path.endsWith(".js")) ?? savedFiles[0];
      draftsRef.current = {};
      setSelectedPath(first?.path ?? "");
      setSource(first?.content ?? "");
      setStatus("Local workspace ready · IndexedDB");
      setStorageReady(true);
    }).catch(reason => { if (alive) { setError(reason instanceof Error ? reason.message : "Could not open local storage."); setStatus("Storage unavailable"); } });
    const tick = window.setInterval(() => setClock(new Date()), 1000);
    return () => { alive = false; window.clearInterval(tick); };
  }, []);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    executorRef.current?.remove();
  }, []);

  useEffect(() => {
    if (!storageReady) return;
    const timer = window.setTimeout(() => {
      void saveSettings({ ...settings, windows: windows.map(({ id, minimized, maximized }) => ({ id, minimized, maximized })) }).catch(reason => setError(reason instanceof Error ? reason.message : "Could not save desktop settings."));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [settings, windows, storageReady]);

  const openApp = (id: AppId) => {
    const z = ++zRef.current;
    setWindows(current => current.some(item => item.id === id)
      ? current.map(item => item.id === id ? { ...item, minimized: false, z } : item)
      : [...current, { id, minimized: false, maximized: false, z }]);
    setActive(id); setStartOpen(false);
  };
  const closeApp = (id: AppId) => { setWindows(current => current.filter(item => item.id !== id)); if (active === id) setActive(null); };
  const focusApp = (id: AppId) => { const z = ++zRef.current; setWindows(current => current.map(item => item.id === id ? { ...item, minimized: false, z } : item)); setActive(id); };
  const minimizeApp = (id: AppId) => { setWindows(current => current.map(item => item.id === id ? { ...item, minimized: true } : item)); if (active === id) setActive(null); };
  const updateFile = async (path: string, contentValue: string) => {
    const file = { path, content: contentValue, updatedAt: Date.now() };
    await putFile(file);
    setFiles(current => current.some(item => item.path === path) ? current.map(item => item.path === path ? file : item) : [...current, file].sort((a,b) => a.path.localeCompare(b.path)));
    setStatus("Saved locally");
  };
  const createFolder = async () => {
    const entered = window.prompt("New folder name", "projects");
    if (entered === null) return;
    const name = entered.trim();
    const markerPath = name + "/nexus-folder-marker.txt";
    if (!validPath(markerPath) || files.some(file => file.path === name || file.path === markerPath || file.path.startsWith(name + "/") || name.startsWith(file.path + "/"))) { setError("Choose a valid folder name without file or folder collisions."); return; }
    await updateFile(markerPath, "");
    setStatus("Folder created locally");
  };
  const removeFolder = async (folder: string) => {
    if (!window.confirm("Delete folder " + folder + " and all its files?")) return;
    const removed = files.filter(file => file.path.startsWith(folder + "/"));
    for (const file of removed) await deleteFile(file.path);
    setFiles(current => current.filter(file => !removed.some(item => item.path === file.path)));
    setStatus("Folder deleted locally");
  };
  const createFile = async () => {
    const entered = window.prompt("New file name", "untitled.js");
    if (entered === null) return;
    const path = entered.trim();
    if (!validPath(path) || files.some(file => file.path === path || file.path.startsWith(path + "/") || path.startsWith(file.path + "/"))) { setError("Choose a valid path that does not collide with an existing file or folder."); return; }
    await updateFile(path, "// New NEXUS file\n");
    setSelectedPath(path); setSource("// New NEXUS file\n"); openApp("code");
  };
  const renameFile = async (file: NexusFile) => {
    const entered = window.prompt("Rename file", file.path);
    if (entered === null) return;
    const path = entered.trim();
    if (path === file.path) return;
    if (!validPath(path) || files.some(item => item.path !== file.path && (item.path === path || item.path.startsWith(path + "/") || path.startsWith(item.path + "/"))) ) { setError("Choose a valid path that does not collide with an existing file or folder."); return; }
    setError("");
    try {
      await moveFile(file.path, path);
      setFiles(current => current.map(item => item.path === file.path ? { ...file, path, updatedAt: Date.now() } : item));
      const draft = draftsRef.current[file.path];
      if (draft !== undefined) { draftsRef.current[path] = draft; delete draftsRef.current[file.path]; }
      if (selectedPath === file.path) setSelectedPath(path);
      setStatus("File renamed locally");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not rename this file.");
      setStatus("Rename failed");
    }
  };
  const removeFile = async (path: string) => {
    if (!window.confirm("Delete " + path + " from this browser?")) return;
    await deleteFile(path);
    const next = files.filter(file => file.path !== path); setFiles(next);
    delete draftsRef.current[path];
    if (selectedPath === path) { const nextFile = next[0]; setSelectedPath(nextFile?.path ?? ""); setSource(nextFile ? (draftsRef.current[nextFile.path] ?? nextFile.content) : ""); }
    setStatus("File deleted locally");
  };
  const chooseFile = (file: NexusFile) => { setSelectedPath(file.path); setSource(draftsRef.current[file.path] ?? file.content); openApp("code"); };
  const uploadFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    try {
      if (selected.length + files.length > 500) throw new Error("A workspace cannot contain more than 500 files.");
      const existingBytes = files.reduce((total, file) => total + bytes(file.content), 0);
      const selectedBytes = selected.reduce((total, file) => total + file.size, 0);
      if (existingBytes + selectedBytes > 5_000_000) throw new Error("Workspace content cannot exceed 5 MB.");
      const selectedNames = new Set<string>();
      for (const file of selected) {
        const collision = files.some(item => item.path === file.name || item.path.startsWith(file.name + "/") || file.name.startsWith(item.path + "/"));
        if (file.size > 250000 || !validPath(file.name) || selectedNames.has(file.name) || collision) throw new Error(file.name + " is too large, invalid, duplicated, or already exists.");
        selectedNames.add(file.name);
      }
      const imported = await Promise.all(selected.map(async file => ({
        path: file.name,
        content: await file.text(),
        updatedAt: Date.now(),
      })));
      const importedBytes = imported.reduce((total, file) => total + bytes(file.content), 0);
      if (existingBytes + importedBytes > 5_000_000) throw new Error("Workspace content cannot exceed 5 MB.");
      await putFiles(imported);
      setFiles(current => [...current, ...imported].sort((a,b) => a.path.localeCompare(b.path)));
      setStatus("Imported files into local workspace");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "File import failed."); }
    finally { event.target.value = ""; }
  };
  const exportBackup = () => {
    const blob = new Blob([JSON.stringify({ format: "nexus-local-workspace-v1", exportedAt: new Date().toISOString(), files })], { type: "application/json" });
    if (blob.size > MAX_BACKUP_BYTES) { setError("Backup exceeds the 32 MB transfer limit."); return; }
    const url = URL.createObjectURL(blob); const anchor = document.createElement("a"); anchor.href = url; anchor.download = "nexus-workspace-backup.json"; anchor.click(); URL.revokeObjectURL(url);
  };
  const importBackup = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; if (!file) return;
    try {
      if (file.size > MAX_BACKUP_BYTES) throw new Error("Backup exceeds the 32 MB transfer limit.");
      const parsed = validateBackup(JSON.parse(await file.text()));
      await replaceFiles(parsed); setFiles(parsed); draftsRef.current = {};
      const first = parsed.find(item => item.path.endsWith(".js")) ?? parsed[0];
      setSelectedPath(first?.path ?? ""); setSource(first?.content ?? "");
      setStatus("Backup restored locally");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not import this backup."); }
    finally { event.target.value = ""; }
  };
  const downloadFile = (file: NexusFile) => {
    const url = URL.createObjectURL(new Blob([file.content], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = file.path.split("/").pop() || "nexus-file.txt"; anchor.click(); URL.revokeObjectURL(url);
  };
  const saveEditor = async () => {
    if (!selectedPath) { setError("Choose a file before saving."); return; }
    setError("");
    setStatus("Saving changes…");
    try {
      const savedSource = source;
      await updateFile(selectedPath, savedSource);
      if (draftsRef.current[selectedPath] === savedSource) delete draftsRef.current[selectedPath];
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save this file.");
      setStatus("Save failed");
    }
  };
  const stopExecution = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    executorRef.current?.remove();
    executorRef.current = null;
    setRunning(false); setOutput(current => [...current, "Execution stopped."]);
  };
  const runCode = () => {
    if (running) return;
    if (bytes(source) > 100000) { setError("Code is limited to 100 KB per run."); return; }
    setError("");
    setOutput(["Starting opaque-origin sandbox…"]);
    setRunning(true);
    const frame = document.createElement("iframe");
    frame.title = "NEXUS isolated JavaScript execution";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.style.cssText = "position:fixed;width:1px;height:1px;left:-10px;top:-10px;border:0;opacity:0;pointer-events:none";
    executorRef.current = frame;
    let channel: MessageChannel;
    let onExecutorReady: ((event: MessageEvent) => void) | null = null;
    let finished = false;
    const finish = (message?: string) => {
      if (finished) return;
      finished = true;
      if (onExecutorReady) window.removeEventListener("message", onExecutorReady);
      frame.remove();
      channel?.port1.close();
      if (executorRef.current === frame) executorRef.current = null;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
      setRunning(false);
      if (message) setOutput(current => [...current, message].slice(-80));
    };
    try {
      channel = new MessageChannel();
      channel.port1.onmessage = (event: MessageEvent<{ type?: string; value?: unknown }>) => {
        const data = event.data;
        if (!data || typeof data !== "object" || typeof data.type !== "string") return;
        const type = data.type;
        if (!["log", "warn", "console_error", "fatal", "done"].includes(type)) return;
        const line = typeof data.value === "string" ? data.value.slice(0, 2000) : "";
        setOutput(current => [...current, line].slice(-80));
        if (type === "fatal" || type === "done") finish();
      };
      channel.port1.onmessageerror = () => finish("Sandbox returned an unreadable message.");
      frame.onerror = () => finish("Could not load the isolated execution environment.");
      onExecutorReady = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow || event.data?.type !== "nexus-executor-ready" || finished) return;
        if (onExecutorReady) window.removeEventListener("message", onExecutorReady);
        frame.contentWindow?.postMessage({ source }, "*", [channel.port2]);
      };
      window.addEventListener("message", onExecutorReady);
      timerRef.current = window.setTimeout(() => { channel.port1.postMessage({ type: "stop" }); timerRef.current = window.setTimeout(() => finish("Execution timed out after 3 seconds."), 500); }, 3000);
      document.body.appendChild(frame);
      // Attach the sandbox flags before initiating the navigation.
      frame.src = "/nexus-executor.html";
    } catch (reason) {
      finish(reason instanceof Error ? reason.message : "Could not start isolated execution.");
    }
  };

  const folders = useMemo(() => Array.from(new Set(files.flatMap(file => file.path.includes("/") ? file.path.split("/").slice(0,-1).map((_,i) => file.path.split("/").slice(0,i+1).join("/")) : []))).sort(), [files]);
  const used = files.reduce((total, file) => total + bytes(file.content), 0);

  return <main className={"nexus-pc nx-wallpaper-" + settings.wallpaper}>
    <header className="nx-topbar"><div className="nx-brand"><span className="nx-mark"><AppWindow size={18}/></span><b>NEXUS</b><span>PC</span></div><div className="nx-local-indicator"><i/> LOCAL WORKSPACE · SECURE BROWSER SIGN-IN</div><div className="nx-top-status">{status}</div></header>
    <section className="nx-desktop" onClick={() => setStartOpen(false)}>
      <div className="nx-desktop-shortcuts" onClick={event => event.stopPropagation()}>
        {(Object.keys(APP_INFO) as AppId[]).map(id => { const Icon = APP_INFO[id].icon; return <button key={id} onClick={() => openApp(id)}><span><Icon size={25}/></span><b>{APP_INFO[id].title}</b></button>; })}
      </div>
      {windows.filter(item => !item.minimized).map(item => {
        const info = APP_INFO[item.id]; const Icon = info.icon;
        return <section key={item.id} className={"nx-window " + (active === item.id ? "is-active " : "") + (item.maximized ? "is-max" : "")} style={{ zIndex: item.z }} onPointerDown={() => focusApp(item.id)} role="dialog" aria-label={info.title + " window"}>
          <div className="nx-window-title"><span><Icon size={15}/>{info.title}</span><div><button aria-label="Minimize" onClick={() => minimizeApp(item.id)}><Minus size={14}/></button><button aria-label="Maximize" onClick={() => setWindows(current => current.map(w => w.id === item.id ? { ...w, maximized: !w.maximized } : w))}><Maximize2 size={13}/></button><button aria-label="Close" onClick={() => closeApp(item.id)}><X size={15}/></button></div></div>
          <div className="nx-window-body">
            {item.id === "files" && <div className="nx-files"><div className="nx-toolbar"><button onClick={createFile}><FilePlus2 size={14}/> New file</button><button onClick={createFolder}><FolderPlus size={14}/> New folder</button><button onClick={() => fileInputRef.current?.click()}><Upload size={14}/> Import files</button><input ref={fileInputRef} hidden type="file" multiple onChange={uploadFiles}/><span>{files.length} files · {(used/1024).toFixed(1)} KB</span></div>{error && <p className="nx-error">{error}</p>}<div className="nx-file-list">{folders.map(folder => <div className="nx-file-row" key={folder}><Folder size={17}/><b>{folder}/</b><button title={"Delete folder " + folder} onClick={() => void removeFolder(folder)}><Trash2 size={14}/></button></div>)}{files.filter(file => !file.path.endsWith("/nexus-folder-marker.txt")).map(file => <div className="nx-file-row" key={file.path}><FileText size={17}/><button className="nx-file-name" onClick={() => chooseFile(file)}>{file.path}</button><small>{bytes(file.content)} B</small><button title="Open in Code Studio" onClick={() => chooseFile(file)}><Code2 size={14}/></button><button title="Download" onClick={() => downloadFile(file)}><Download size={14}/></button><button title="Rename" onClick={() => void renameFile(file)}><Save size={14}/></button><button title="Delete" onClick={() => void removeFile(file.path)}><Trash2 size={14}/></button></div>)}</div><p className="nx-hint">Files stay in this browser profile. Clearing browser site data can remove them; export a backup to keep a copy.</p></div>}
            {item.id === "code" && <div className="nx-code"><div className="nx-code-toolbar"><select aria-label="Choose source file" value={selectedPath} onChange={event => { const file = files.find(f => f.path === event.target.value); if (file) { setSelectedPath(file.path); setSource(draftsRef.current[file.path] ?? file.content); } }}><option value="" disabled>Select a file</option>{files.map(file => <option key={file.path} value={file.path}>{file.path}</option>)}</select><button onClick={() => void saveEditor()}><Save size={14}/> Save</button><button onClick={runCode} disabled={running}><Play size={14}/> Run</button><button onClick={stopExecution} disabled={!running}><Square size={13}/> Stop</button></div>{error && <p className="nx-error">{error}</p>}<textarea aria-label="Code editor" spellCheck={false} value={source} onChange={event => { const value = event.target.value; setSource(value); if (selectedPath) draftsRef.current[selectedPath] = value; }}/><div className="nx-output-head">OUTPUT <span>{running ? "RUNNING" : "OPAQUE SANDBOX"}</span></div><pre className="nx-output">{output.join("\n")}</pre><p className="nx-hint">JavaScript only · opaque-origin sandbox · 3-second limit · no workspace storage or network access. This is not a Linux terminal.</p></div>}
            {item.id === "settings" && <div className="nx-settings"><h2>Desktop settings</h2><p>Personalize your local NEXUS desktop.</p><label>Wallpaper</label><div className="nx-wallpapers">{(["aurora","violet","ocean","sunset"] as const).map(wallpaper => <button key={wallpaper} className={"nx-wallpaper-choice nx-wallpaper-" + wallpaper + (settings.wallpaper === wallpaper ? " selected" : "")} onClick={() => setSettings(current => ({ ...current, wallpaper }))}>{wallpaper}</button>)}</div><h3>Workspace backup</h3><p>Export your files as JSON or restore a previously exported NEXUS backup.</p><div className="nx-backup-actions"><button onClick={exportBackup}><Download size={15}/> Export backup</button><button onClick={() => importInputRef.current?.click()}><Upload size={15}/> Import backup</button><input ref={importInputRef} hidden type="file" accept="application/json,.json" onChange={importBackup}/></div>{error && <p className="nx-error">{error}</p>}</div>}
            {item.id === "browser" && <NexusBrowserApp apiBase={NEXUS_API_BASE} token={authToken} authStatus={authStatus} userId={authUserId} onSignIn={startBrowserSignIn}/>}
            {item.id === "system" && <div className="nx-system"><div className="nx-system-icon"><HardDrive size={28}/></div><h2>NEXUS PC</h2><p>Independent local browser desktop</p><dl><div><dt>Authentication</dt><dd>Not required</dd></div><div><dt>Cloud dependency</dt><dd>None</dd></div><div><dt>File storage</dt><dd>IndexedDB · local browser</dd></div><div><dt>Code runtime</dt><dd>Opaque-origin sandboxed frame</dd></div><div><dt>Workspace files</dt><dd>{files.length}</dd></div><div><dt>Stored content</dt><dd>{used.toLocaleString()} bytes</dd></div><div><dt>Browser</dt><dd>{navigator.userAgent.includes("Chrome") ? "Chromium-based" : "Web browser"}</dd></div></dl><p className="nx-hint">NEXUS runs inside the browser sandbox. It does not provide a native operating system, Linux VM, or unrestricted terminal.</p></div>}
          </div>
        </section>;
      })}
      {startOpen && <div className="nx-start" onClick={event => event.stopPropagation()}><b>Workspace</b>{(Object.keys(APP_INFO) as AppId[]).map(id => { const Icon = APP_INFO[id].icon; return <button key={id} onClick={() => openApp(id)}><Icon size={17}/><span><strong>{APP_INFO[id].title}</strong><small>{APP_INFO[id].description}</small></span></button>; })}</div>}
    </section>
    <footer className="nx-taskbar"><button className="nx-start-button" aria-label="Start menu" onClick={() => setStartOpen(value => !value)}><LayoutGrid size={19}/></button><div className="nx-task-apps">{windows.map(item => { const Icon = APP_INFO[item.id].icon; return <button key={item.id} className={active === item.id && !item.minimized ? "active" : ""} title={APP_INFO[item.id].title} onClick={() => item.minimized || active !== item.id ? focusApp(item.id) : minimizeApp(item.id)}><Icon size={16}/></button>; })}</div><div className="nx-clock"><b>{clock.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</b><small>{clock.toLocaleDateString([], { day: "2-digit", month: "short" })}</small></div></footer>
  </main>;
}
