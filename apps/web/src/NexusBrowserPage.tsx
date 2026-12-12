import { useEffect, useMemo, useRef, useState } from "react";
import type { RuntimeAvailability, RuntimeStatusResponse } from "@bigfish/contracts";
import { Cloud, Code2, FileCode2, FilePlus2, Folder, Laptop, Play, Save, ShieldCheck, Square, Terminal, Trash2 } from "lucide-react";

type WorkspaceFile = { path: string; content: string };
const DEFAULT_FILES: WorkspaceFile[] = [
  { path: "hello.js", content: '// Your first BIGFISH NEXUS program\nconsole.log("Hello from BIGFISH NEXUS!");\n\nconst platform = "Chromebook";\nconsole.log("Running locally in your browser on", platform);' },
  { path: "README.md", content: "# My NEXUS workspace\n\nYour files are saved to your BIGFISH cloud workspace when you press Save.\n\nThe local JavaScript runner is a limited browser sandbox, not a Linux terminal." }
];

const LEGACY_STORAGE_KEY = "bigfish.nexus.workspace.v1";

function parseFiles(value: unknown): WorkspaceFile[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) return null;
  const files: WorkspaceFile[] = [];
  const seenPaths = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const file = item as WorkspaceFile;
    const path = typeof file.path === "string" ? file.path.trim() : "";
    const segments = path.split("/");
    const validPath = path.length <= 240 && segments.length <= 8 && segments.every(segment => segment === ".keep" || /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(segment));
    if (!validPath || seenPaths.has(path) || typeof file.content !== "string" || file.content.length > 100000) continue;
    seenPaths.add(path);
    files.push({ path, content: file.content });
  }
  return files.length ? files : null;
}

function validateFiles(value: unknown): WorkspaceFile[] {
  return parseFiles(value) ?? DEFAULT_FILES;
}

function readLegacyFiles(workspaceId: string): WorkspaceFile[] | null {
  try {
    const raw = window.localStorage.getItem(LEGACY_STORAGE_KEY + "." + encodeURIComponent(workspaceId));
    return raw ? parseFiles(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

type RuntimeUiStatus = RuntimeAvailability | "loading";
type RuntimeUiState = {
  browserJavaScript?: { status?: RuntimeUiStatus };
  cloudLinux?: { status?: RuntimeUiStatus; reason?: string };
  deviceRuntime?: { status?: RuntimeUiStatus; reason?: string };
};

export function NexusBrowserPage({ apiBase, token }: { apiBase: string; token: string }) {
  const [files, setFiles] = useState<WorkspaceFile[]>(DEFAULT_FILES);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [workspaceLoading, setWorkspaceLoading] = useState(true);
  const [selectedPath, setSelectedPath] = useState("hello.js");
  const [output, setOutput] = useState<string[]>(["NEXUS browser sandbox ready.", "Select hello.js and press Run to test local JavaScript."]);
  const [running, setRunning] = useState(false);
  const [saved, setSaved] = useState(true);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeUiState>({ browserJavaScript: { status: "available" }, cloudLinux: { status: "loading" }, deviceRuntime: { status: "loading" } });
  const [runtimeStatusMessage, setRuntimeStatusMessage] = useState("Checking connected runtime capabilities…");
  const workerRef = useRef<Worker | null>(null);
  const timerRef = useRef<number | null>(null);
  const activeExecutionRef = useRef<{ id: string; startedAt: number; serverTracked: boolean; localLockKey?: string } | null>(null);
  const activeFile = useMemo(() => files.find(file => file.path === selectedPath) ?? files.find(file => !file.path.endsWith("/.keep")) ?? files[0], [files, selectedPath]);

  useEffect(() => {
    const controller = new AbortController();
    setWorkspaceId(null);
    setWorkspaceLoading(true);
    setFiles(DEFAULT_FILES);
    setSelectedPath(DEFAULT_FILES[0].path);
    setSaved(false);
    setOutput(["NEXUS browser sandbox ready.", "Loading your authenticated cloud workspace…"]);
    setRuntimeStatus({ browserJavaScript: { status: "available" }, cloudLinux: { status: "loading" }, deviceRuntime: { status: "loading" } });
    setRuntimeStatusMessage("Checking connected runtime capabilities…");
    fetch(apiBase + "/v1/runtime/status", {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: controller.signal,
    })
      .then(async response => {
        if (!response.ok) throw new Error(response.status === 401 ? "Your session needs to be refreshed." : "Runtime status is temporarily unavailable.");
        return response.json() as Promise<RuntimeStatusResponse>;
      })
      .then(async data => {
        if (controller.signal.aborted) return;
        if (typeof data.workspaceId !== "string" || !data.workspaceId) throw new Error("Workspace identity was not returned by the API.");
        const filesResponse = await fetch(apiBase + "/v1/nexus/files", {
          headers: { Authorization: "Bearer " + token, Accept: "application/json" },
          signal: controller.signal,
        });
        if (!filesResponse.ok) throw new Error(filesResponse.status === 401 ? "Your session needs to be refreshed." : "Your cloud files are temporarily unavailable.");
        const cloudData = await filesResponse.json() as { files?: unknown };
        if (controller.signal.aborted) return;
        const hasCloudFiles = Array.isArray(cloudData.files) && cloudData.files.length > 0;
        const legacyFiles = hasCloudFiles ? null : readLegacyFiles(data.workspaceId);
        const restored = hasCloudFiles ? validateFiles(cloudData.files) : legacyFiles ?? DEFAULT_FILES;
        setWorkspaceId(data.workspaceId);
        setFiles(restored);
        setSelectedPath(restored.find(file => !file.path.endsWith("/.keep"))?.path ?? restored[0].path);
        setSaved(hasCloudFiles);
        setWorkspaceLoading(false);
        setOutput(legacyFiles
          ? ["Older browser-saved files were found.", "Press Save to move them into your BIGFISH cloud workspace."]
          : ["NEXUS cloud workspace ready.", "Your saved files are loaded from BIGFISH cloud storage."]);
        setRuntimeStatus(data.runtimes ?? {});
        setRuntimeStatusMessage("Cloud workspace and runtime capabilities are up to date.");
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        setWorkspaceId(null);
        setWorkspaceLoading(false);
        setFiles(DEFAULT_FILES);
        setSelectedPath(DEFAULT_FILES[0].path);
        setRuntimeStatus({
          browserJavaScript: { status: "available" },
          cloudLinux: { status: "unavailable" },
          deviceRuntime: { status: "unavailable" },
        });
        setRuntimeStatusMessage(error instanceof Error ? error.message : "Could not load runtime status.");
      });
    return () => controller.abort();
  }, [apiBase, token]);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    workerRef.current?.terminate();
    workerRef.current = null;
  }, []);

  const updateContent = (content: string) => {
    if (workspaceLoading) return;
    setFiles(current => current.map(file => file.path === selectedPath ? { ...file, content } : file));
    setSaved(false);
  };

  const saveFiles = async () => {
    try {
      if (!workspaceId) throw new Error("Workspace identity is not ready.");
      const response = await fetch(apiBase + "/v1/nexus/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ files }),
      });
      const data = await response.json().catch(() => ({})) as { error?: unknown; message?: unknown };
      if (!response.ok) {
        const message = typeof data.message === "string" ? data.message : typeof data.error === "string" ? data.error : "Cloud save failed.";
        throw new Error(message);
      }
      setSaved(true);
      setOutput(current => [...current, "Workspace saved to BIGFISH cloud storage."]);
    } catch (error) {
      setSaved(false);
      setOutput(current => [...current, "Cloud save failed: " + (error instanceof Error ? error.message : "please try again.")]);
    }
  };

  const addFile = () => {
    if (workspaceLoading) return;
    if (files.length >= 30) {
      setOutput(current => [...current, "File limit reached (30 files)."]);
      return;
    }
    let index = 1;
    let path = "untitled.js";
    while (files.some(file => file.path === path)) path = `untitled-${++index}.js`;
    setFiles(current => [...current, { path, content: "// New JavaScript file\nconsole.log('It works!');" }]);
    setSelectedPath(path);
    setSaved(false);
  };

  const deleteFile = () => {
    if (workspaceLoading || !activeFile || files.filter(file => !file.path.endsWith("/.keep")).length <= 1) return;
    const remaining = files.filter(file => file.path !== selectedPath);
    setFiles(remaining);
    setSelectedPath(remaining[0].path);
    setSaved(false);
  };

  const finishExecutionRecord = (status: "completed" | "failed" | "cancelled" | "timed_out") => {
    const active = activeExecutionRef.current;
    if (!active) return;
    activeExecutionRef.current = null;
    const durationMs = Math.max(0, Math.min(3000, Math.round(performance.now() - active.startedAt)));
    if (active.localLockKey) {
      try {
        const lock = JSON.parse(window.localStorage.getItem(active.localLockKey) ?? "null") as { id?: string } | null;
        if (lock?.id === active.id) window.localStorage.removeItem(active.localLockKey);
      } catch { /* Local fallback locks expire automatically. */ }
    }
    if (active.serverTracked) {
      void fetch(apiBase + "/v1/nexus/executions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ executionId: active.id, action: status, durationMs, outputBytes: 0 }),
      }).catch(() => undefined);
    }
  };
  const stopRun = () => {
    if (!workerRef.current) return;
    workerRef.current.terminate();
    workerRef.current = null;
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    setRunning(false);
    finishExecutionRecord("cancelled");
    setOutput(current => [...current, "Execution stopped."]);
  };

  const runCode = async () => {
    if (!activeFile || !activeFile.path.endsWith(".js")) {
      setOutput(current => [...current, "This first runtime prototype executes .js files only."]);
      return;
    }
    stopExisting();
    setOutput(["Requesting a bounded browser execution slot…"]);
    setRunning(true);
    const executionId = crypto.randomUUID();
    let serverTracked = false;
    let localLockKey: string | undefined;
    try {
      let reservation: Response | null = null;
      try {
        reservation = await fetch(apiBase + "/v1/nexus/executions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({ executionId, action: "start" }),
        });
      } catch {
        reservation = null;
      }
      if (reservation?.ok) {
        serverTracked = true;
      } else if (!reservation || reservation.status === 404 || reservation.status === 503) {
        if (!workspaceId) throw new Error("Your cloud workspace is not ready.");
        const now = Date.now();
        const keyBase = "bigfish.nexus.localQuota.v1." + encodeURIComponent(workspaceId);
        const runsKey = keyBase + ".runs";
        localLockKey = keyBase + ".active";
        const priorRuns = JSON.parse(window.localStorage.getItem(runsKey) ?? "[]") as unknown;
        const recentRuns = Array.isArray(priorRuns) ? priorRuns.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > now - 86400000) : [];
        const priorLock = JSON.parse(window.localStorage.getItem(localLockKey) ?? "null") as { expiresAt?: number } | null;
        if (recentRuns.length >= 30) throw new Error("Local preview limit reached: 30 browser runs per 24 hours.");
        if (priorLock && typeof priorLock.expiresAt === "number" && priorLock.expiresAt > now) throw new Error("Another NEXUS browser execution is still active in this browser.");
        recentRuns.push(now);
        window.localStorage.setItem(runsKey, JSON.stringify(recentRuns));
        window.localStorage.setItem(localLockKey, JSON.stringify({ id: executionId, expiresAt: now + 15000 }));
      } else {
        const reservationData = await reservation.json().catch(() => ({})) as { message?: string };
        throw new Error(reservationData.message || "The runtime quota service rejected this execution.");
      }
      activeExecutionRef.current = { id: executionId, startedAt: performance.now(), serverTracked, localLockKey };
    } catch (error) {
      setRunning(false);
      setOutput([error instanceof Error ? error.message : "Could not reserve a runtime execution slot."]);
      return;
    }
    setOutput([serverTracked ? "Starting isolated browser execution…" : "Preview API quota ledger is not deployed; using a local 30-runs/day safety limit. Execution remains browser-local."]);

    let worker: Worker;
    try {
      worker = new Worker("/nexus-worker.js", { name: "NEXUS isolated JavaScript runner" });
    } catch (error) {
      setOutput([ "Could not start the isolated JavaScript worker.", error instanceof Error ? error.message : String(error) ]);
      setRunning(false);
      finishExecutionRecord("failed");
      return;
    }
    workerRef.current = worker;
    let finished = false;

    const finish = (status: "completed" | "failed" | "timed_out" = "completed") => {
      if (finished) return;
      finished = true;
      worker.terminate();
      if (workerRef.current === worker) workerRef.current = null;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
      setRunning(false);
      finishExecutionRecord(status);
    };

    worker.onmessage = (event: MessageEvent<{ type?: string; value?: unknown }>) => {
      const type = event.data?.type;
      if (typeof type !== "string") return;
      const line = String(event.data.value ?? "").slice(0, 2000);

      if (type === "ready") {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          setOutput(current => [...current, "Execution timed out after 3 seconds."]);
          finish("timed_out");
        }, 3000);
        return;
      }

      if (type === "log" || type === "warn" || type === "console_error" || type === "fatal" || type === "done") {
        if (line) setOutput(current => [...current, line].slice(-80));
      }
      if (type === "done" || type === "fatal") finish(type === "done" ? "completed" : "failed");
    };

    worker.onerror = event => {
      setOutput(current => [...current, event.message || "The isolated JavaScript worker failed."]);
      finish("failed");
    };
    worker.onmessageerror = () => {
      setOutput(current => [...current, "The isolated JavaScript worker returned an unreadable message."]);
      finish("failed");
    };

    worker.postMessage({ source: activeFile.content });
    timerRef.current = window.setTimeout(() => {
      setOutput(current => [...current, "Execution worker failed to start within 10 seconds."]);
      finish("timed_out");
    }, 10000);
  };

  const stopExisting = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    workerRef.current?.terminate();
    workerRef.current = null;
    setRunning(false);
    finishExecutionRecord("cancelled");
  };

  return <section className="nexus-page">
    <div className="nexus-heading">
      <div><div className="nexus-eyebrow">BIGFISH WORKSPACE / RUNTIME</div><h1>NEXUS <span>Browser</span></h1><p>A cloud-synced browser workspace designed to work on restricted Chromebooks.</p></div>
      <div className="nexus-state"><i/> CLOUD WORKSPACE</div>
    </div>
    <div className="nexus-notice"><ShieldCheck size={17}/><div><b>Honest runtime status</b><span>JavaScript runs in a short-lived isolated browser worker. This is not Linux: it cannot run shell commands, background services, or access your Chromebook files.</span></div></div>
    <div className="nexus-layout">
      <aside className="nexus-files">
        <div className="nexus-pane-title"><span><Folder size={15}/> FILES</span><button onClick={addFile} title="New file" disabled={workspaceLoading}><FilePlus2 size={16}/></button></div>
        {files.filter(file => !file.path.endsWith("/.keep")).map(file => <button key={file.path} className={"nexus-file " + (file.path === selectedPath ? "active" : "")} onClick={() => setSelectedPath(file.path)}><FileCode2 size={15}/><span>{file.path}</span></button>)}
        <div className="nexus-file-foot"><span>{files.filter(file => !file.path.endsWith("/.keep")).length} files</span><button onClick={deleteFile} disabled={workspaceLoading || files.filter(file => !file.path.endsWith("/.keep")).length <= 1} title="Delete selected file"><Trash2 size={14}/></button></div>
      </aside>
      <div className="nexus-workarea">
        <div className="nexus-toolbar"><div className="nexus-current-file"><Code2 size={15}/>{activeFile?.path ?? "No file"} {!saved && <em>UNSAVED</em>}</div><div className="nexus-actions"><button className="nexus-save" onClick={saveFiles} disabled={!workspaceId}><Save size={14}/> Save</button><button className="nexus-run" onClick={runCode} disabled={workspaceLoading || running || !activeFile?.path.endsWith(".js")}><Play size={14}/> Run</button><button className="nexus-stop" onClick={stopRun} disabled={!running}><Square size={13}/></button></div></div>
        <textarea className="nexus-editor" spellCheck={false} aria-label="Code editor" disabled={workspaceLoading} value={activeFile?.content ?? ""} onChange={event => updateContent(event.target.value)} />
        <div className="nexus-output-head"><span><Terminal size={14}/> OUTPUT</span><button onClick={() => setOutput([])}>Clear</button></div>
        <pre className="nexus-output" aria-live="polite">{output.map((line, index) => <span key={index}>{line}\n</span>)}</pre>
      </div>
      <aside className="nexus-runtime">
        <div className="nexus-pane-title"><span><ActivityIcon/> RUNTIMES</span></div>
        <div className="nexus-runtime-card active"><div><Laptop size={17}/><b>Browser local</b></div><span className="nexus-pill good">{runtimeLabel(runtimeStatus?.browserJavaScript?.status)}</span><p>JavaScript sandbox · current tab</p></div>
        <div className="nexus-runtime-card"><div><Cloud size={17}/><b>Cloud Linux</b></div><span className="nexus-pill pending">{runtimeLabel(runtimeStatus?.cloudLinux?.status)}</span><p>{runtimeStatus?.cloudLinux?.reason ?? "A separate isolated execution host is not enabled."}</p></div>
        <div className="nexus-runtime-card"><div><Terminal size={17}/><b>Chromebook agent</b></div><span className="nexus-pill pending">{runtimeLabel(runtimeStatus?.deviceRuntime?.status)}</span><p>{runtimeStatus?.deviceRuntime?.reason ?? "Requires an administrator-approved local service."}</p></div>
        <div className="nexus-storage"><b>Storage</b><span>BIGFISH cloud storage</span><small>Files sync to your authenticated account. JavaScript still executes locally in this browser tab.</small></div>
      </aside>
    </div>
    <div className="nexus-footer"><span><ShieldCheck size={14}/> Isolated execution · No network access from the code worker · {runtimeStatusMessage}</span><span>{running ? "RUNNING" : "READY"}</span></div>
  </section>;
}

function runtimeLabel(status?: RuntimeUiStatus): string {
  switch (status) {
    case "available": return "AVAILABLE";
    case "not_configured": return "NOT CONFIGURED";
    case "not_connected": return "NOT CONNECTED";
    case "unavailable": return "UNAVAILABLE";
    case "loading": return "CHECKING";
    default: return "UNKNOWN";
  }
}

function ActivityIcon() {
  return <span className="nexus-activity-icon">●</span>;
}
