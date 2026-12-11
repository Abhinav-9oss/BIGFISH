import { useEffect, useMemo, useRef, useState } from "react";
import type { RuntimeAvailability, RuntimeStatusResponse } from "@bigfish/contracts";
import { Cloud, Code2, FileCode2, FilePlus2, Folder, Laptop, Play, Save, ShieldCheck, Square, Terminal, Trash2 } from "lucide-react";

type WorkspaceFile = { path: string; content: string };
const STORAGE_KEY = "bigfish.nexus.workspace.v1";
const storageKeyFor = (workspaceId: string) => `${STORAGE_KEY}.${encodeURIComponent(workspaceId)}`;
const DEFAULT_FILES: WorkspaceFile[] = [
  { path: "hello.js", content: '// Your first BIGFISH NEXUS program\nconsole.log("Hello from BIGFISH NEXUS!");\n\nconst platform = "Chromebook";\nconsole.log("Running locally in your browser on", platform);' },
  { path: "README.md", content: "# My NEXUS workspace\n\nFiles are saved in this browser on this device.\n\nThe local JavaScript runner is a limited browser sandbox, not a Linux terminal." }
];

function readFiles(workspaceId: string): WorkspaceFile[] {
  try {
    const raw = localStorage.getItem(storageKeyFor(workspaceId));
    if (!raw) return DEFAULT_FILES;
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || value.length < 1 || value.length > 30) return DEFAULT_FILES;
    const files: WorkspaceFile[] = [];
    const seenPaths = new Set<string>();
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const file = item as WorkspaceFile;
      const path = typeof file.path === "string" ? file.path.trim() : "";
      if (!path || path.length > 80 || seenPaths.has(path) || typeof file.content !== "string" || file.content.length > 50000) continue;
      seenPaths.add(path);
      files.push({ path, content: file.content });
    }
    return files.length ? files : DEFAULT_FILES;
  } catch {
    return DEFAULT_FILES;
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
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const messageHandlerRef = useRef<((event: MessageEvent) => void) | null>(null);
  const timerRef = useRef<number | null>(null);
  const activeFile = useMemo(() => files.find(file => file.path === selectedPath) ?? files[0], [files, selectedPath]);

  useEffect(() => {
    const controller = new AbortController();
    setWorkspaceId(null);
    setWorkspaceLoading(true);
    setFiles(DEFAULT_FILES);
    setSelectedPath(DEFAULT_FILES[0].path);
    setSaved(true);
    setOutput(["NEXUS browser sandbox ready.", "Loading your authenticated workspace…"]);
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
      .then(data => {
        if (controller.signal.aborted) return;
        if (typeof data.workspaceId !== "string" || !data.workspaceId) throw new Error("Workspace identity was not returned by the API.");
        setWorkspaceId(data.workspaceId);
        setWorkspaceLoading(false);
        const restored = readFiles(data.workspaceId);
        setFiles(restored);
        setSelectedPath(restored[0].path);
        setSaved(true);
        setRuntimeStatus(data.runtimes ?? {});
        setRuntimeStatusMessage("Runtime capabilities are up to date.");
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
    if (messageHandlerRef.current) window.removeEventListener("message", messageHandlerRef.current);
    frameRef.current?.contentWindow?.postMessage({ __bigfishNexusControl: "stop" }, "*");
    frameRef.current?.remove();
  }, []);

  const updateContent = (content: string) => {
    if (workspaceLoading) return;
    setFiles(current => current.map(file => file.path === selectedPath ? { ...file, content } : file));
    setSaved(false);
  };

  const saveFiles = () => {
    try {
      if (!workspaceId) throw new Error("Workspace identity is not ready.");
      localStorage.setItem(storageKeyFor(workspaceId), JSON.stringify(files));
      setSaved(true);
      setOutput(current => [...current, "Workspace saved in this browser."]);
    } catch {
      setSaved(false);
      setOutput(current => [...current, "Save failed: workspace is not ready, or browser storage is full or disabled."]);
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
    if (workspaceLoading || !activeFile || files.length <= 1) return;
    const remaining = files.filter(file => file.path !== selectedPath);
    setFiles(remaining);
    setSelectedPath(remaining[0].path);
    setSaved(false);
  };

  const stopRun = () => {
    frameRef.current?.contentWindow?.postMessage({ __bigfishNexusControl: "stop" }, "*");
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    frameRef.current?.remove();
    frameRef.current = null;
    if (messageHandlerRef.current) window.removeEventListener("message", messageHandlerRef.current);
    messageHandlerRef.current = null;
    setRunning(false);
    setOutput(current => [...current, "Execution stopped."]);
  };

  const runCode = () => {
    if (!activeFile || !activeFile.path.endsWith(".js")) {
      setOutput(current => [...current, "This first runtime prototype executes .js files only."]);
      return;
    }
    stopExisting();
    setOutput(["Starting isolated browser execution…"]);
    setRunning(true);

    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.title = "BIGFISH NEXUS isolated code runner";
    frame.style.cssText = "position:fixed;width:1px;height:1px;left:-10000px;top:-10000px;border:0";
    frameRef.current = frame;

    const encodedCode = JSON.stringify(activeFile.content).replace(/</g, "\\u003c");
    const runId = crypto.randomUUID();
    const runnerHtml = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-src 'none'; form-action 'none'; base-uri 'none'"><script>
      parent.postMessage({ __bigfishNexusBootstrap: true, runId: "${runId}", stage: "iframe_script_started" }, "*");
      const source = ${encodedCode};
      let activeWorker = null;
      window.addEventListener("message", event => {
        if (event.data && event.data.__bigfishNexusControl === "stop") activeWorker?.terminate();
      });
      const workerSource = [
        "self.onmessage = ({ data }) => {",
        "  self.postMessage({ type: 'ready' });",
        "  let outputCount = 0;",
        "  const send = (type, value) => { if (type === 'log' || type === 'warn' || type === 'console_error' || type === 'fatal') { if (outputCount >= 80) return; outputCount += 1; } self.postMessage({ type, value: String(value).slice(0, 2000) }); }",
        "  const format = value => { if (typeof value === 'string') return value; try { return JSON.stringify(value); } catch { return String(value); } };",
        "  const safeConsole = { log: (...values) => send('log', values.map(format).join(' ')), info: (...values) => send('log', values.map(format).join(' ')), warn: (...values) => send('warn', values.map(format).join(' ')), error: (...values) => send('console_error', values.map(format).join(' ')) };",
        "  try {",
        "    const execute = new Function('console', '\"use strict\"; return (async () => {' + String.fromCharCode(10) + data.source + String.fromCharCode(10) + '})();');",
        "    Promise.resolve(execute(safeConsole)).then(() => send('done', 'Execution completed.')).catch(error => send('fatal', error && error.message ? error.message : String(error)));",
        "  } catch (error) { send('fatal', error && error.message ? error.message : String(error)); }",
        "};"
      ].join(String.fromCharCode(10));
      try {
        const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
        activeWorker = new Worker(workerUrl);
        parent.postMessage({ __bigfishNexusBootstrap: true, runId: "${runId}", stage: "worker_created" }, "*");
        const revokeWorkerUrl = () => URL.revokeObjectURL(workerUrl);
        activeWorker.addEventListener("message", revokeWorkerUrl, { once: true });
        activeWorker.addEventListener("error", revokeWorkerUrl, { once: true });
        activeWorker.onmessage = event => parent.postMessage({ __bigfishNexus: true, runId: "${runId}", ...event.data }, '*');
        activeWorker.onerror = event => parent.postMessage({ __bigfishNexus: true, runId: "${runId}", type: 'fatal', value: event.message || 'Worker execution failed.' }, '*');
        activeWorker.postMessage({ source });
      } catch (error) {
        parent.postMessage({ __bigfishNexus: true, runId: "${runId}", type: 'fatal', value: error && error.message ? error.message : 'Browser worker is unavailable.' }, '*');
      }
    </script>`;
    frame.src = "data:text/html;charset=utf-8," + encodeURIComponent(runnerHtml);

    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || !event.data || event.data.runId !== runId) return;
      if (event.data.__bigfishNexusBootstrap === true) {
        setOutput(current => [...current, "Sandbox: " + String(event.data.stage ?? "initialized") + "."]);
        return;
      }
      if (event.data.__bigfishNexus !== true) return;
      const line = String(event.data.value ?? "").slice(0, 2000);
      if (event.data.type === "ready") {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          setOutput(current => [...current, "Execution timed out after 3 seconds."]);
          finish();
        }, 3000);
        return;
      }
      if (event.data.type === "log" || event.data.type === "warn" || event.data.type === "console_error" || event.data.type === "fatal") {
        setOutput(current => [...current, line].slice(-80));
      }
      if (event.data.type === "done" || event.data.type === "fatal") finish();
    };
    const finish = () => {
      frame.contentWindow?.postMessage({ __bigfishNexusControl: "stop" }, "*");
      window.removeEventListener("message", onMessage);
      if (messageHandlerRef.current === onMessage) messageHandlerRef.current = null;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
      frame.remove();
      if (frameRef.current === frame) frameRef.current = null;
      setRunning(false);
    };
    messageHandlerRef.current = onMessage;
    window.addEventListener("message", onMessage);
    frame.onload = () => {
      // The iframe is deliberately isolated from the parent origin and network.
    };
    document.body.appendChild(frame);
    timerRef.current = window.setTimeout(() => {
      setOutput(current => [...current, "Execution worker failed to start within 10 seconds."]);
      finish();
    }, 10000);
  };

  const stopExisting = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
    if (messageHandlerRef.current) window.removeEventListener("message", messageHandlerRef.current);
    messageHandlerRef.current = null;
    frameRef.current?.contentWindow?.postMessage({ __bigfishNexusControl: "stop" }, "*");
    frameRef.current?.remove();
    frameRef.current = null;
    setRunning(false);
  };

  return <section className="nexus-page">
    <div className="nexus-heading">
      <div><div className="nexus-eyebrow">BIGFISH WORKSPACE / RUNTIME</div><h1>NEXUS <span>Browser</span></h1><p>A browser-based coding workspace designed to work on restricted Chromebooks.</p></div>
      <div className="nexus-state"><i/> LOCAL WORKSPACE READY</div>
    </div>
    <div className="nexus-notice"><ShieldCheck size={17}/><div><b>Honest runtime status</b><span>JavaScript runs in a short-lived isolated browser frame. This is not Linux: it cannot run shell commands, background services, or access your Chromebook files.</span></div></div>
    <div className="nexus-layout">
      <aside className="nexus-files">
        <div className="nexus-pane-title"><span><Folder size={15}/> FILES</span><button onClick={addFile} title="New file" disabled={workspaceLoading}><FilePlus2 size={16}/></button></div>
        {files.map(file => <button key={file.path} className={"nexus-file " + (file.path === selectedPath ? "active" : "")} onClick={() => setSelectedPath(file.path)}><FileCode2 size={15}/><span>{file.path}</span></button>)}
        <div className="nexus-file-foot"><span>{files.length} files</span><button onClick={deleteFile} disabled={workspaceLoading || files.length <= 1} title="Delete selected file"><Trash2 size={14}/></button></div>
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
        <div className="nexus-storage"><b>Storage</b><span>Saved in this browser only</span><small>Cloud sync is not connected yet. Use Save before leaving this page.</small></div>
      </aside>
    </div>
    <div className="nexus-footer"><span><ShieldCheck size={14}/> Isolated execution · No network access from the code frame · {runtimeStatusMessage}</span><span>{running ? "RUNNING" : "READY"}</span></div>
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
