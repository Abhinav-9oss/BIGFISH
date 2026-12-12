import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  AppWindow, Battery, Bell, Globe, Code2, Cloud, Download, FileText, Folder, FolderPlus, LayoutGrid, Maximize2,
  Minus, Monitor, Pencil, Search, Settings2, Store, Terminal, Trash2, Upload, Wifi, X,
  type LucideIcon,
} from "lucide-react";
import { NexusBrowserPage } from "./NexusBrowserPage";
import "./NexusDesktopShell.css";

type AppId = "code" | "files" | "settings" | "system" | "browser" | "appstore" | "notifications" | "runtime";
type Wallpaper = "aurora" | "violet" | "ocean" | "sunset";
type DesktopWindow = {
  id: AppId;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  minimized: boolean;
  maximized: boolean;
};

const APP_META: Record<AppId, { title: string; description: string; icon: LucideIcon }> = {
  code: { title: "Code Studio", description: "Edit and run browser-based projects", icon: Code2 },
  files: { title: "Cloud Files", description: "Your files stored in BIGFISH", icon: Folder },
  settings: { title: "Settings", description: "Personalize your NEXUS desktop", icon: Settings2 },
  system: { title: "System Info", description: "Runtime and cloud status", icon: Monitor },
  browser: { title: "Browser", description: "Browse the web in a protected window", icon: Globe },
  appstore: { title: "App Library", description: "Install and manage NEXUS apps", icon: Store },
  notifications: { title: "Notifications", description: "Manage desktop notifications", icon: Bell },
  runtime: { title: "Runtime Manager", description: "Inspect execution environments", icon: Terminal },
};
const APP_ORDER: AppId[] = ["code", "files", "settings", "system", "browser", "appstore", "notifications", "runtime"];
const DEFAULT_INSTALLED_APPS: AppId[] = ["code", "files", "settings", "system", "browser", "appstore"];

export function NexusDesktopShell({ apiBase, token }: { apiBase: string; token: string }) {
  const [windows, setWindows] = useState<DesktopWindow[]>([]);
  const [activeWindow, setActiveWindow] = useState<AppId | null>(null);
  const [startOpen, setStartOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [wallpaper, setWallpaper] = useState<Wallpaper>("aurora");
  const [preferenceStatus, setPreferenceStatus] = useState<"loading" | "synced" | "saving" | "local-only">("loading");
  const [desktopStateLoaded, setDesktopStateLoaded] = useState(false);
  const [installedApps, setInstalledApps] = useState<AppId[]>(DEFAULT_INSTALLED_APPS);
  const [clock, setClock] = useState(() => new Date());
  const desktopRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ id: AppId; pointerId: number; x: number; y: number; left: number; top: number } | null>(null);
  const zIndexRef = useRef(10);

  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setDesktopStateLoaded(false);
    setWindows([]);
    setActiveWindow(null);
    fetch(apiBase + "/v1/nexus/settings", {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error("Cloud preferences are not available.");
      return response.json() as Promise<{ wallpaper?: unknown; desktopState?: { windows?: unknown; activeWindow?: unknown; installedApps?: unknown } }>;
    }).then(data => {
      if (controller.signal.aborted) return;
      if (data.wallpaper === "aurora" || data.wallpaper === "violet" || data.wallpaper === "ocean" || data.wallpaper === "sunset") {
        setWallpaper(data.wallpaper);
      }
      const savedApps = data.desktopState?.installedApps;
      if (Array.isArray(savedApps)) {
        const validApps = savedApps.filter((value): value is AppId => typeof value === "string" && APP_ORDER.includes(value as AppId));
        setInstalledApps(Array.from(new Set(["appstore" as AppId, ...validApps])));
      } else {
        setInstalledApps(DEFAULT_INSTALLED_APPS);
      }
      const rawWindows = data.desktopState?.windows;
      if (Array.isArray(rawWindows)) {
        const restored = rawWindows.flatMap(raw => {
          if (!raw || typeof raw !== "object") return [];
          const item = raw as Record<string, unknown>;
          if (typeof item.id !== "string" || !APP_ORDER.includes(item.id as AppId)) return [];
          if (![item.x, item.y, item.width, item.height, item.zIndex].every(value => typeof value === "number" && Number.isFinite(value))) return [];
          if (typeof item.minimized !== "boolean" || typeof item.maximized !== "boolean") return [];
          return [{
            id: item.id as AppId,
            x: Math.max(0, Math.min(3000, item.x as number)),
            y: Math.max(0, Math.min(3000, item.y as number)),
            width: Math.max(320, Math.min(1600, item.width as number)),
            height: Math.max(230, Math.min(1200, item.height as number)),
            zIndex: Math.max(1, Math.min(10000, item.zIndex as number)),
            minimized: item.minimized,
            maximized: item.maximized,
          }];
        });
        setWindows(restored);
        zIndexRef.current = Math.max(10, ...restored.map(item => item.zIndex));
        const active = data.desktopState?.activeWindow;
        setActiveWindow(typeof active === "string" && restored.some(item => item.id === active) ? active as AppId : null);
      }
      setPreferenceStatus("synced");
      setDesktopStateLoaded(true);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setPreferenceStatus("local-only");
        setDesktopStateLoaded(true);
      }
    });
    return () => controller.abort();
  }, [apiBase, token]);

  useEffect(() => {
    if (!desktopStateLoaded) return;
    const timer = window.setTimeout(() => {
      setPreferenceStatus("saving");
      fetch(apiBase + "/v1/nexus/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ desktopState: { windows, activeWindow, installedApps } }),
      }).then(response => {
        if (!response.ok) throw new Error("Desktop session sync failed.");
        setPreferenceStatus("synced");
      }).catch(() => setPreferenceStatus("local-only"));
    }, 650);
    return () => window.clearTimeout(timer);
  }, [windows, activeWindow, installedApps, desktopStateLoaded, apiBase, token]);

  const changeWallpaper = async (value: Wallpaper) => {
    setWallpaper(value);
    setPreferenceStatus("saving");
    try {
      const response = await fetch(apiBase + "/v1/nexus/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ wallpaper: value }),
      });
      if (!response.ok) throw new Error("Cloud preference save failed.");
      setPreferenceStatus("synced");
    } catch {
      setPreferenceStatus("local-only");
    }
  };

  const focusWindow = (id: AppId) => {
    const zIndex = ++zIndexRef.current;
    setWindows(current => current.map(item => item.id === id ? { ...item, minimized: false, zIndex } : item));
    setActiveWindow(id);
  };

  const openApp = (id: AppId) => {
    const zIndex = ++zIndexRef.current;
    setWindows(current => {
      const existing = current.find(item => item.id === id);
      if (existing) return current.map(item => item.id === id ? { ...item, minimized: false, zIndex } : item);
      const desktop = desktopRef.current;
      const availableWidth = desktop?.clientWidth ?? 1100;
      const availableHeight = desktop?.clientHeight ?? 680;
      const sizes: Record<AppId, { width: number; height: number }> = {
        code: { width: 1040, height: 690 },
        files: { width: 650, height: 500 },
        settings: { width: 620, height: 510 },
        system: { width: 560, height: 430 },
        browser: { width: 1040, height: 690 },
        appstore: { width: 760, height: 620 },
        notifications: { width: 560, height: 480 },
        runtime: { width: 700, height: 620 },
      };
      const size = sizes[id];
      const width = Math.min(size.width, Math.max(360, availableWidth - 36));
      const height = Math.min(size.height, Math.max(300, availableHeight - 30));
      const offset = (current.length % 5) * 28;
      return [...current, {
        id,
        x: Math.max(12, Math.round((availableWidth - width) / 2) + offset),
        y: Math.max(12, 38 + offset),
        width,
        height,
        zIndex,
        minimized: false,
        maximized: false,
      }];
    });
    setActiveWindow(id);
    setStartOpen(false);
    setSearch("");
  };

  const closeWindow = (id: AppId) => {
    setWindows(current => current.filter(item => item.id !== id));
    if (activeWindow === id) setActiveWindow(null);
  };

  const minimizeWindow = (id: AppId) => {
    setWindows(current => current.map(item => item.id === id ? { ...item, minimized: true } : item));
    if (activeWindow === id) setActiveWindow(null);
  };

  const toggleMaximize = (id: AppId) => {
    const zIndex = ++zIndexRef.current;
    setWindows(current => current.map(item => item.id === id ? { ...item, maximized: !item.maximized, minimized: false, zIndex } : item));
    setActiveWindow(id);
  };

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>, item: DesktopWindow) => {
    if (event.button !== 0 || item.maximized || (event.target as HTMLElement).closest("button")) return;
    dragRef.current = { id: item.id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: item.x, top: item.y };
    event.currentTarget.setPointerCapture(event.pointerId);
    focusWindow(item.id);
  };

  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !desktopRef.current) return;
    const maxLeft = Math.max(0, desktopRef.current.clientWidth - 260);
    const maxTop = Math.max(0, desktopRef.current.clientHeight - 100);
    const left = Math.min(maxLeft, Math.max(0, drag.left + event.clientX - drag.x));
    const top = Math.min(maxTop, Math.max(0, drag.top + event.clientY - drag.y));
    setWindows(current => current.map(item => item.id === drag.id ? { ...item, x: left, y: top } : item));
  };

  const stopDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
  };

  const filteredApps = APP_ORDER.filter(id => installedApps.includes(id)).filter(id => {
    const query = search.trim().toLowerCase();
    return !query || APP_META[id].title.toLowerCase().includes(query) || APP_META[id].description.toLowerCase().includes(query);
  });

  return <section className={"nexus-desktop-shell nexus-wallpaper-" + wallpaper} aria-label="NEXUS cloud desktop" data-cloud-status={preferenceStatus}>
    <div className="nexus-desktop-topbar">
      <div className="nexus-desktop-brand"><span className="nexus-brand-mark"><AppWindow size={17}/></span><b>NEXUS</b><span>Cloud Desktop</span></div>
      <div className="nexus-desktop-cloud"><Cloud size={14}/> BIGFISH cloud workspace <i/></div>
    </div>

    <div className="nexus-desktop-area" ref={desktopRef} onPointerDown={() => setStartOpen(false)}>
      <div className="nexus-desktop-icons" onPointerDown={event => event.stopPropagation()}>
        {APP_ORDER.filter(id => installedApps.includes(id)).map(id => {
          const Icon = APP_META[id].icon;
          return <button className="nexus-desktop-icon" key={id} onClick={() => openApp(id)} aria-label={"Open " + APP_META[id].title}>
            <span><Icon size={25}/></span><b>{APP_META[id].title}</b>
          </button>;
        })}
      </div>

      {windows.filter(item => !item.minimized).map(item => {
        const meta = APP_META[item.id];
        const Icon = meta.icon;
        return <section
          className={"nexus-app-window " + (activeWindow === item.id ? "is-active " : "") + (item.maximized ? "is-maximized" : "") + " nexus-window-" + item.id}
          key={item.id}
          role="dialog"
          aria-label={meta.title + " window"}
          style={{
            left: item.maximized ? 12 : item.x,
            top: item.maximized ? 12 : item.y,
            width: item.maximized ? "calc(100% - 24px)" : item.width,
            height: item.maximized ? "calc(100% - 24px)" : item.height,
            zIndex: item.zIndex,
          }}
          onPointerDown={() => focusWindow(item.id)}
        >
          <div
            className="nexus-window-titlebar"
            onPointerDown={event => startDrag(event, item)}
            onPointerMove={moveDrag}
            onPointerUp={stopDrag}
            onPointerCancel={stopDrag}
          >
            <div className="nexus-window-title"><Icon size={15}/><b>{meta.title}</b></div>
            <div className="nexus-window-controls">
              <button title="Minimize" aria-label={"Minimize " + meta.title} onClick={() => minimizeWindow(item.id)}><Minus size={14}/></button>
              <button title={item.maximized ? "Restore" : "Maximize"} aria-label={(item.maximized ? "Restore " : "Maximize ") + meta.title} onClick={() => toggleMaximize(item.id)}><Maximize2 size={13}/></button>
              <button title="Close" aria-label={"Close " + meta.title} onClick={() => closeWindow(item.id)}><X size={15}/></button>
            </div>
          </div>
          <div className="nexus-app-window-content">
            {item.id === "code" && <NexusBrowserPage apiBase={apiBase} token={token}/>}
            {item.id === "files" && <CloudFilesApp apiBase={apiBase} token={token} onOpenCode={() => openApp("code")}/>}
            {item.id === "settings" && <SettingsApp wallpaper={wallpaper} preferenceStatus={preferenceStatus} onWallpaperChange={changeWallpaper} apiBase={apiBase} token={token}/>}
            {item.id === "system" && <SystemInfoApp/>}\n            {item.id === "browser" && <BrowserApp/>}\n            {item.id === "appstore" && <AppLibraryApp installedApps={installedApps} onInstall={id => setInstalledApps(current => Array.from(new Set([...current, id])))} onUninstall={id => { setInstalledApps(current => current.filter(value => value !== id)); setWindows(current => current.filter(value => value.id !== id)); if (activeWindow === id) setActiveWindow(null); }}/>}\n            {item.id === "notifications" && <NotificationsApp/>}\n            {item.id === "runtime" && <RuntimeManagerApp apiBase={apiBase} token={token}/> }
          </div>
        </section>;
      })}

      {startOpen && <div className="nexus-start-menu" onPointerDown={event => event.stopPropagation()}>
        <div className="nexus-start-search"><Search size={16}/><input aria-label="Search apps" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search apps and settings"/></div>
        <div className="nexus-start-label">{search ? "SEARCH RESULTS" : "PINNED APPS"}</div>
        <div className="nexus-start-apps">
          {filteredApps.map(id => {
            const Icon = APP_META[id].icon;
            return <button key={id} onClick={() => openApp(id)}><span><Icon size={19}/></span><div><b>{APP_META[id].title}</b><small>{APP_META[id].description}</small></div></button>;
          })}
          {filteredApps.length === 0 && <p className="nexus-start-empty">No matching apps.</p>}
        </div>
        <div className="nexus-start-footer"><span><span className="nexus-start-avatar">N</span> NEXUS Workspace</span><span>Cloud session</span></div>
      </div>}
    </div>

    <footer className="nexus-taskbar">
      <button className={"nexus-start-button " + (startOpen ? "active" : "")} onClick={() => setStartOpen(value => !value)} aria-label="Start"><LayoutGrid size={20}/></button>
      <div className="nexus-taskbar-apps">
        {windows.map(item => {
          const Icon = APP_META[item.id].icon;
          return <button
            key={item.id}
            className={(activeWindow === item.id && !item.minimized ? "active " : "") + (item.minimized ? "minimized" : "")}
            onClick={() => item.minimized || activeWindow !== item.id ? focusWindow(item.id) : minimizeWindow(item.id)}
            aria-label={"Switch to " + APP_META[item.id].title}
            title={APP_META[item.id].title}
          ><Icon size={17}/></button>;
        })}
      </div>
      <div className="nexus-taskbar-tray">
        <span className="nexus-tray-cloud"><Wifi size={14}/> Online</span>
        <Battery size={15}/>
        <div className="nexus-taskbar-clock"><b>{clock.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</b><small>{clock.toLocaleDateString([], { day: "2-digit", month: "short" })}</small></div>
      </div>
    </footer>
  </section>;
}

type NexusCloudFile = { path: string; content: string; updated_at?: string };

function validWorkspacePath(path: string): boolean {
  const segments = path.split("/");
  return path.length <= 240 && segments.length <= 8 && segments.every(segment =>
    segment === ".keep" || /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(segment)
  );
}

function CloudFilesApp({ apiBase, token, onOpenCode }: { apiBase: string; token: string; onOpenCode: () => void }) {
  const [files, setFiles] = useState<NexusCloudFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [folderName, setFolderName] = useState("");
  const [showFolderInput, setShowFolderInput] = useState(false);

  const loadFiles = async (signal?: AbortSignal) => {
    const response = await fetch(apiBase + "/v1/nexus/files", {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal,
    });
    if (!response.ok) throw new Error(response.status === 401 ? "Your session needs to be refreshed." : "Cloud file storage is not available yet.");
    const data = await response.json() as { files?: NexusCloudFile[] };
    if (!signal?.aborted) setFiles(Array.isArray(data.files) ? data.files : []);
  };

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    loadFiles(controller.signal)
      .catch(reason => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load cloud files.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [apiBase, token]);

  const saveSnapshot = async (nextFiles: NexusCloudFile[]) => {
    if (nextFiles.filter(file => !file.path.endsWith("/.keep")).length < 1) {
      setError("Keep at least one regular file so your cloud workspace remains usable.");
      return false;
    }
    if (nextFiles.length > 100) {
      setError("Your workspace has reached its 100-file limit.");
      return false;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch(apiBase + "/v1/nexus/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ files: nextFiles.map(({ path, content }) => ({ path, content })) }),
      });
      const data = await response.json().catch(() => ({})) as { message?: string; error?: string };
      if (!response.ok) throw new Error(data.message || data.error || "Could not sync cloud files.");
      setFiles(nextFiles);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Cloud sync failed.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const usedBytes = files.reduce((total, file) => total + new TextEncoder().encode(file.content).byteLength, 0);
  const folders = Array.from(new Set(files.flatMap(file => {
    const parts = file.path.split("/");
    return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
  }))).sort((a, b) => a.localeCompare(b));
  const visibleFiles = files.filter(file => !file.path.endsWith("/.keep"));

  const createFolder = async (event: FormEvent) => {
    event.preventDefault();
    const name = folderName.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name)) {
      setError("Folder names must start with a letter or number and use only letters, numbers, dots, underscores or hyphens.");
      return;
    }
    const marker = name + "/.keep";
    if (files.some(file => file.path === name || file.path === marker || file.path.startsWith(name + "/"))) {
      setError("A folder with that name already exists.");
      return;
    }
    const baseFiles = files.length ? files : [{ path: "README.md", content: "# My NEXUS workspace\n\nYour cloud files live here." }];
    const ok = await saveSnapshot([...baseFiles, { path: marker, content: "" }]);
    if (ok) {
      setFolderName("");
      setShowFolderInput(false);
    }
  };

  const renameFolder = async (folder: string) => {
    const parts = folder.split("/");
    const oldName = parts[parts.length - 1];
    const entered = window.prompt("Rename folder", oldName);
    if (entered === null) return;
    const name = entered.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(name)) {
      setError("That folder name is not valid.");
      return;
    }
    const parent = parts.slice(0, -1).join("/");
    const nextFolder = parent ? parent + "/" + name : name;
    if (nextFolder === folder) return;
    if (files.some(file => (file.path === nextFolder || file.path.startsWith(nextFolder + "/")) && !file.path.startsWith(folder + "/"))) {
      setError("A file or folder already uses that path.");
      return;
    }
    const next = files.map(file => file.path.startsWith(folder + "/")
      ? { ...file, path: nextFolder + file.path.slice(folder.length) }
      : file);
    await saveSnapshot(next);
  };

  const deleteFolder = async (folder: string) => {
    if (!window.confirm("Delete the folder and all files inside " + folder + "?")) return;
    const next = files.filter(file => !file.path.startsWith(folder + "/"));
    if (next.filter(file => !file.path.endsWith("/.keep")).length === 0) {
      setError("Keep at least one regular file in your cloud workspace.");
      return;
    }
    await saveSnapshot(next);
  };

  const renameFile = async (file: NexusCloudFile) => {
    const entered = window.prompt("Rename file", file.path);
    if (entered === null) return;
    const nextPath = entered.trim();
    if (!validWorkspacePath(nextPath) || nextPath.endsWith("/.keep")) {
      setError("That file path is not valid.");
      return;
    }
    if (files.some(item => item.path === nextPath)) {
      setError("A file already uses that path.");
      return;
    }
    await saveSnapshot(files.map(item => item.path === file.path ? { ...item, path: nextPath } : item));
  };

  const deleteFile = async (path: string) => {
    if (!window.confirm("Delete " + path + "?")) return;
    const next = files.filter(file => file.path !== path);
    if (next.filter(file => !file.path.endsWith("/.keep")).length === 0) {
      setError("Keep at least one regular file in your cloud workspace.");
      return;
    }
    await saveSnapshot(next);
  };

  const downloadFile = (file: NexusCloudFile) => {
    const blob = new Blob([file.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.path.split("/").pop() || "nexus-file.txt";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const uploadFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    if (!selected.length) return;
    const next = [...files];
    try {
      for (const file of selected) {
        if (file.size > 100000) throw new Error(file.name + " exceeds the 100 KB per-file limit.");
        if (!validWorkspacePath(file.name) || file.name.endsWith("/.keep")) throw new Error(file.name + " is not a supported workspace file name.");
        const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
        if (!new Set(["txt", "md", "js", "jsx", "ts", "tsx", "json", "css", "html", "xml", "csv", "yml", "yaml", "py"]).has(extension)) {
          throw new Error(file.name + " is not a supported text-file type.");
        }
        if (next.some(item => item.path === file.name)) throw new Error(file.name + " already exists in the workspace.");
        next.push({ path: file.name, content: await file.text() });
      }
      await saveSnapshot(next);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Upload failed.");
    } finally {
      event.target.value = "";
    }
  };

  return <div className="nexus-files-app">
    <div className="nexus-app-intro"><div><div className="nexus-app-eyebrow">YOUR BIGFISH ACCOUNT</div><h2>Cloud Files</h2><p>Manage text files and folders in your private cloud workspace. Changes sync to your signed-in account.</p></div><button onClick={onOpenCode}><Code2 size={15}/> Open Code Studio</button></div>
    <div className="nexus-files-toolbar">
      <div className="nexus-files-actions">
        <button type="button" onClick={() => setShowFolderInput(value => !value)} disabled={busy}><FolderPlus size={14}/> New folder</button>
        <label className="nexus-upload-button"><Upload size={14}/> Upload text files<input type="file" multiple accept=".txt,.md,.js,.jsx,.ts,.tsx,.json,.css,.html,.xml,.csv,.yml,.yaml,.py" onChange={uploadFiles} disabled={busy}/></label>
        <button type="button" onClick={() => { setLoading(true); loadFiles().catch(reason => setError(reason instanceof Error ? reason.message : "Refresh failed.")).finally(() => setLoading(false)); }} disabled={busy || loading}><Cloud size={14}/> Refresh</button>
      </div>
      <span>{files.length}/100 items · {usedBytes.toLocaleString()}/2,000,000 bytes · {busy ? "Syncing…" : "Cloud sync"}</span>
    </div>
    {showFolderInput && <form className="nexus-folder-form" onSubmit={createFolder}><input aria-label="New folder name" value={folderName} onChange={event => setFolderName(event.target.value)} placeholder="Folder name" maxLength={40}/><button type="submit" disabled={busy || !folderName.trim()}>Create</button><button type="button" onClick={() => setShowFolderInput(false)}>Cancel</button></form>}
    {error && <div className="nexus-files-state error" role="alert">{error}</div>}
    {loading ? <div className="nexus-files-state">Loading your cloud files…</div> : files.length === 0 ? <div className="nexus-files-state">No cloud files saved yet. Open Code Studio and press Save to upload your starter workspace.</div> :
      <div className="nexus-cloud-file-list">
        {folders.map(folder => <div className="nexus-cloud-file" key={"folder:" + folder}><span><Folder size={17}/></span><div><b>{folder}/</b><small>Cloud folder</small></div><div className="nexus-file-row-actions"><button type="button" title={"Rename " + folder} aria-label={"Rename folder " + folder} onClick={() => renameFolder(folder)} disabled={busy}><Pencil size={14}/></button><button type="button" title={"Delete " + folder} aria-label={"Delete folder " + folder} onClick={() => deleteFolder(folder)} disabled={busy}><Trash2 size={14}/></button></div></div>)}
        {visibleFiles.map(file => <div className="nexus-cloud-file" key={file.path}><span><FileText size={17}/></span><div><b>{file.path}</b><small>{new TextEncoder().encode(file.content).byteLength.toLocaleString()} bytes · Cloud storage</small></div><div className="nexus-file-row-actions"><button type="button" title={"Download " + file.path} aria-label={"Download " + file.path} onClick={() => downloadFile(file)}><Download size={14}/></button><button type="button" title={"Rename " + file.path} aria-label={"Rename file " + file.path} onClick={() => renameFile(file)} disabled={busy}><Pencil size={14}/></button><button type="button" title={"Delete " + file.path} aria-label={"Delete file " + file.path} onClick={() => deleteFile(file.path)} disabled={busy}><Trash2 size={14}/></button></div></div>)}
      </div>}
    <div className="nexus-files-foot"><Cloud size={14}/> Private to your signed-in BIGFISH workspace · text files up to 100 KB each</div>
  </div>;
}

function AppLibraryApp({ installedApps, onInstall, onUninstall }: { installedApps: AppId[]; onInstall: (id: AppId) => void; onUninstall: (id: AppId) => void }) {
  return <div className="nexus-app-library">
    <div className="nexus-app-eyebrow">NEXUS ECOSYSTEM</div><h2>App Library</h2>
    <p>Manage built-in apps. Core workspace apps cannot be removed.</p>
    <div className="nexus-library-list">
      {APP_ORDER.map(id => {
        const item = { id, title: APP_META[id].title, description: APP_META[id].description };
        const core = ["code", "files", "settings", "system", "appstore", "browser"].includes(id);
        const installed = installedApps.includes(id);
        return <div className="nexus-library-item" key={id}>
          <div className="nexus-library-icon">{(() => { const Icon = APP_META[id].icon; return <Icon size={18}/>; })()}</div>
          <div><b>{item.title}</b><small>{item.description}</small></div>
          {core ? <span className="nexus-library-core">Core</span> : installed
            ? <button type="button" onClick={() => onUninstall(id)}>Remove</button>
            : <button type="button" onClick={() => onInstall(id)}>Install</button>}
        </div>;
      })}
    </div>
    <p className="nexus-library-note">Apps run inside the browser and only receive the permissions their browser APIs allow.</p>
  </div>;
}

function BrowserApp() {
  const [address, setAddress] = useState("https://example.com");
  const [currentUrl, setCurrentUrl] = useState("https://example.com");
  const [error, setError] = useState("");
  const navigate = (event: FormEvent) => {
    event.preventDefault();
    let candidate = address.trim();
    if (!candidate) return;
    const lowerCandidate = candidate.toLowerCase();
    if (lowerCandidate.startsWith("javascript:") || lowerCandidate.startsWith("data:") || lowerCandidate.startsWith("file:") || lowerCandidate.startsWith("vbscript:")) {
      setError("Only HTTP and HTTPS addresses are supported.");
      return;
    }
    if (!lowerCandidate.startsWith("http://") && !lowerCandidate.startsWith("https://")) candidate = "https://" + candidate;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("Only HTTP and HTTPS addresses are supported.");
      setCurrentUrl(parsed.toString());
      setAddress(parsed.toString());
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Enter a valid web address.");
    }
  };
  return <div className="nexus-browser-app">
    <form className="nexus-browser-toolbar" onSubmit={navigate}>
      <input aria-label="Web address" value={address} onChange={event => setAddress(event.target.value)} placeholder="https://example.com"/>
      <button type="submit">Go</button>
      <button type="button" onClick={() => window.open(currentUrl, "_blank", "noopener,noreferrer")}>Open tab</button>
      <button type="button" onClick={() => navigator.clipboard?.writeText(currentUrl).catch(() => setError("Clipboard access was denied by the browser."))}>Copy link</button>
    </form>
    {error && <p className="nexus-browser-error" role="alert">{error}</p>}
    <iframe title="NEXUS protected browser view" src={currentUrl} sandbox="allow-forms allow-scripts" referrerPolicy="no-referrer"/>
    <p className="nexus-browser-note">Some websites block embedded views. Use Open tab when a site does not allow framing. This browser cannot access your Chromebook files.</p>
  </div>;
}

function NotificationsApp() {
  const [permission, setPermission] = useState<NotificationPermission>(() => typeof Notification === "undefined" ? "denied" : Notification.permission);
  const [message, setMessage] = useState("NEXUS is ready.");
  const [status, setStatus] = useState("");
  const enable = async () => {
    if (typeof Notification === "undefined") { setStatus("Notifications are not supported in this browser."); return; }
    const result = await Notification.requestPermission();
    setPermission(result);
    setStatus(result === "granted" ? "Notifications enabled for this browser." : "Permission was not granted.");
  };
  const send = () => {
    if (permission !== "granted" || typeof Notification === "undefined") { setStatus("Enable notifications first."); return; }
    new Notification("NEXUS", { body: message.slice(0, 180) });
    setStatus("Test notification sent.");
  };
  return <div className="nexus-notifications-app">
    <div className="nexus-app-eyebrow">DESKTOP SERVICES</div><h2>Notifications</h2>
    <p>Notifications use the browser's own permission system.</p>
    <div className="nexus-notification-status">Permission: <b>{permission}</b></div>
    <button type="button" onClick={enable}>Enable notifications</button>
    <label>Test message<input value={message} maxLength={180} onChange={event => setMessage(event.target.value)}/></label>
    <button type="button" onClick={send} disabled={permission !== "granted"}>Send test notification</button>
    {status && <p role="status">{status}</p>}
  </div>;
}

function RuntimeManagerApp({ apiBase, token }: { apiBase: string; token: string }) {
  const [data, setData] = useState<{ runtimes?: Record<string, { status?: string; reason?: string; scope?: string; capabilities?: string[]; limitations?: string[] }> } | null>(null);
  const [quota, setQuota] = useState<{ runsUsed24Hours: number; runsLimit24Hours: number; concurrentRuns: number; concurrentLimit: number; timeoutMs: number } | null>(null);
  const [recent, setRecent] = useState<Array<{ id: string; status: string; duration_ms: number; created_at: string }>>([]);
  const [error, setError] = useState("");
  const refresh = async () => {
    setError("");
    try {
      const headers = { Authorization: "Bearer " + token, Accept: "application/json" };
      const statusResponse = await fetch(apiBase + "/v1/runtime/status", { headers });
      if (!statusResponse.ok) throw new Error(statusResponse.status === 401 ? "Sign in again to inspect runtimes." : "Runtime status is unavailable.");
      setData(await statusResponse.json());
      const executionResponse = await fetch(apiBase + "/v1/nexus/executions", { headers });
      if (executionResponse.status === 404 || executionResponse.status === 503) {
        setQuota(null);
        setRecent([]);
        setError("The execution ledger is not deployed to this preview yet. Browser runs use a local-only safety limit here.");
        return;
      }
      if (!executionResponse.ok) throw new Error(executionResponse.status === 401 ? "Sign in again to inspect execution history." : "Execution history is unavailable.");
      const executionData = await executionResponse.json();
      setQuota(executionData.quota ?? null);
      setRecent(Array.isArray(executionData.recent) ? executionData.recent : []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Runtime check failed."); }
  };
  useEffect(() => { void refresh(); }, [apiBase, token]);
  return <div className="nexus-runtime-app">
    <div className="nexus-app-eyebrow">EXECUTION CONTROL PLANE</div><h2>Runtime Manager</h2>
    <p>Runtime status is reported by BIGFISH. No shell is exposed unless an isolated provider is configured.</p>
    <button type="button" onClick={() => void refresh()}>Refresh status</button>
    {error && <p role="alert">{error}</p>}
    {Object.entries(data?.runtimes ?? {}).map(([key, value]) => <div className="nexus-runtime-row" key={key}><b>{key}</b><span>{value.status ?? "unknown"}</span><small>{value.reason ?? value.scope ?? (value.capabilities ?? []).join(", ")}</small></div>)}
    {quota && <section className="nexus-runtime-quota"><b>Browser runtime limits</b><span>{quota.runsUsed24Hours}/{quota.runsLimit24Hours} runs in the last 24 hours</span><span>{quota.concurrentRuns}/{quota.concurrentLimit} active runs · {quota.timeoutMs / 1000}s maximum</span></section>}
    <h3>Recent executions</h3>
    {recent.length ? recent.map(run => <div className="nexus-runtime-row" key={run.id}><b>{run.status}</b><span>{run.duration_ms} ms</span><small>{new Date(run.created_at).toLocaleString()}</small></div>) : <p>No browser executions recorded yet.</p>}
  </div>;
}

function SettingsApp({ wallpaper, preferenceStatus, onWallpaperChange, apiBase, token }: { wallpaper: Wallpaper; preferenceStatus: "loading" | "synced" | "saving" | "local-only"; onWallpaperChange: (value: Wallpaper) => void; apiBase: string; token: string }) {
  const [dataStatus, setDataStatus] = useState("");
  const exportWorkspace = async () => {
    setDataStatus("Preparing your export…");
    try {
      const response = await fetch(apiBase + "/v1/nexus/export", { headers: { Authorization: "Bearer " + token, Accept: "application/json" } });
      if (!response.ok) throw new Error("Workspace export is unavailable.");
      const data = await response.json();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "nexus-workspace-export.json";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDataStatus("Your NEXUS workspace export was downloaded.");
    } catch (reason) { setDataStatus(reason instanceof Error ? reason.message : "Export failed."); }
  };
  const restoreWorkspace = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 2200000) throw new Error("The selected backup is larger than the 2.2 MB import limit.");
      const backup = JSON.parse(await file.text()) as { schemaVersion?: unknown; files?: unknown; settings?: { wallpaper?: unknown; desktopState?: unknown } };
      if (backup.schemaVersion !== 1 || !Array.isArray(backup.files) || !backup.settings || typeof backup.settings !== "object") {
        throw new Error("This is not a supported NEXUS workspace backup.");
      }
      if (!window.confirm("Restore this backup? It will replace your current NEXUS files and desktop preferences.")) return;
      setDataStatus("Restoring cloud files…");
      const filesResponse = await fetch(apiBase + "/v1/nexus/files", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ files: backup.files.length ? backup.files.map(item => {
          if (!item || typeof item !== "object") return item;
          const record = item as Record<string, unknown>;
          return { path: record.path, content: record.content };
        }) : [{ path: "README.md", content: "# Restored NEXUS workspace\\n\\nNo files were present in the selected backup." }] }),
      });
      if (!filesResponse.ok) throw new Error("The file restore was rejected. Check the backup and workspace limits.");
      setDataStatus("Files restored. Restoring desktop preferences…");
      const settingsResponse = await fetch(apiBase + "/v1/nexus/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ wallpaper: ["aurora", "violet", "ocean", "sunset"].includes(String(backup.settings.wallpaper)) ? backup.settings.wallpaper : "aurora", desktopState: backup.settings.desktopState && typeof backup.settings.desktopState === "object" && Array.isArray((backup.settings.desktopState as { windows?: unknown }).windows) ? backup.settings.desktopState : { windows: [], activeWindow: null, installedApps: DEFAULT_INSTALLED_APPS } }),
      });
      if (!settingsResponse.ok) throw new Error("Files were restored, but desktop preferences could not be restored. You can retry this backup.");
      setDataStatus("Workspace restored. Reloading…");
      window.location.reload();
    } catch (reason) {
      setDataStatus(reason instanceof Error ? reason.message : "Workspace restore failed.");
    } finally {
      event.target.value = "";
    }
  };
  const deleteWorkspace = async () => {
    const confirmation = window.prompt("This permanently deletes NEXUS cloud files and desktop preferences for this account. Type DELETE to confirm.");
    if (confirmation !== "DELETE") return;
    setDataStatus("Deleting NEXUS workspace data…");
    try {
      const response = await fetch(apiBase + "/v1/nexus/workspace", { method: "DELETE", headers: { Authorization: "Bearer " + token } });
      if (!response.ok) throw new Error("Workspace data could not be deleted.");
      setDataStatus("NEXUS workspace data deleted. Reloading…");
      window.location.reload();
    } catch (reason) { setDataStatus(reason instanceof Error ? reason.message : "Deletion failed."); }
  };
  const options: Array<{ id: Wallpaper; label: string; description: string }> = [
    { id: "aurora", label: "Aurora", description: "Deep blue and teal" },
    { id: "violet", label: "Violet", description: "Purple glow" },
    { id: "ocean", label: "Ocean", description: "Blue horizon" },
    { id: "sunset", label: "Sunset", description: "Warm evening" },
  ];
  return <div className="nexus-settings-app">
    <div className="nexus-app-eyebrow">PERSONALIZATION</div><h2>Desktop settings</h2><p>Choose the look of your NEXUS workspace.</p>
    <h3>Wallpaper</h3>
    <div className="nexus-wallpaper-options">
      {options.map(option => <button key={option.id} className={wallpaper === option.id ? "selected" : ""} onClick={() => onWallpaperChange(option.id)}>
        <span className={"nexus-wallpaper-preview nexus-wallpaper-" + option.id}/><b>{option.label}</b><small>{option.description}</small>
      </button>)}
    </div>
    <div className="nexus-settings-note"><Cloud size={15}/> {preferenceStatus === "loading" ? "Loading your cloud preferences…" : preferenceStatus === "saving" ? "Saving wallpaper to your BIGFISH account…" : preferenceStatus === "synced" ? "Wallpaper synced to your BIGFISH account. It will follow you to other devices." : "Cloud sync is unavailable. This wallpaper is only applied in this browser session."}</div>
    <section className="nexus-data-tools"><h3>Workspace data</h3><p>Export or restore a NEXUS backup, or delete NEXUS data without deleting your BIGFISH account.</p><div><button type="button" onClick={() => void exportWorkspace()}>Export workspace</button><label className="nexus-restore-button">Restore backup<input type="file" accept="application/json,.json" onChange={event => void restoreWorkspace(event)}/></label><button type="button" className="danger" onClick={() => void deleteWorkspace()}>Delete NEXUS data</button></div>{dataStatus && <small role="status">{dataStatus}</small>}</section>
  </div>;
}

function SystemInfoApp() {
  return <div className="nexus-system-app">
    <div className="nexus-system-hero"><span><Monitor size={25}/></span><div><div className="nexus-app-eyebrow">SYSTEM OVERVIEW</div><h2>NEXUS Cloud Desktop</h2><p>A PC-like workspace running inside your browser.</p></div></div>
    <div className="nexus-system-grid">
      <div><small>PLATFORM</small><b>Browser-based</b><span>Runs inside Chrome</span></div>
      <div><small>STORAGE</small><b>BIGFISH Cloud</b><span>Account-scoped workspace files</span></div>
      <div><small>LOCAL RUNTIME</small><b>JavaScript sandbox</b><span>Current browser tab only</span></div>
      <div><small>CLOUD LINUX</small><b>Not configured</b><span>No remote shell is enabled</span></div>
    </div>
    <p className="nexus-system-disclaimer">NEXUS does not replace ChromeOS or access Chromebook system files. It provides its own desktop-style environment and web apps.</p>
  </div>;
}
