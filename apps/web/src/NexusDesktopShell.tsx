import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  AppWindow, Battery, Code2, Cloud, FileText, Folder, LayoutGrid, Maximize2,
  Minus, Monitor, Search, Settings2, Wifi, X,
  type LucideIcon,
} from "lucide-react";
import { NexusBrowserPage } from "./NexusBrowserPage";
import "./NexusDesktopShell.css";

type AppId = "code" | "files" | "settings" | "system";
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
};
const APP_ORDER: AppId[] = ["code", "files", "settings", "system"];

export function NexusDesktopShell({ apiBase, token }: { apiBase: string; token: string }) {
  const [windows, setWindows] = useState<DesktopWindow[]>([]);
  const [activeWindow, setActiveWindow] = useState<AppId | null>(null);
  const [startOpen, setStartOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [wallpaper, setWallpaper] = useState<Wallpaper>("aurora");
  const [preferenceStatus, setPreferenceStatus] = useState<"loading" | "synced" | "saving" | "local-only">("loading");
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
    fetch(apiBase + "/v1/nexus/settings", {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error("Cloud preferences are not available.");
      return response.json() as Promise<{ wallpaper?: unknown }>;
    }).then(data => {
      if (controller.signal.aborted) return;
      if (data.wallpaper === "aurora" || data.wallpaper === "violet" || data.wallpaper === "ocean" || data.wallpaper === "sunset") {
        setWallpaper(data.wallpaper);
      }
      setPreferenceStatus("synced");
    }).catch(() => {
      if (!controller.signal.aborted) setPreferenceStatus("local-only");
    });
    return () => controller.abort();
  }, [apiBase, token]);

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

  const filteredApps = APP_ORDER.filter(id => {
    const query = search.trim().toLowerCase();
    return !query || APP_META[id].title.toLowerCase().includes(query) || APP_META[id].description.toLowerCase().includes(query);
  });

  return <section className={"nexus-desktop-shell nexus-wallpaper-" + wallpaper} aria-label="NEXUS cloud desktop">
    <div className="nexus-desktop-topbar">
      <div className="nexus-desktop-brand"><span className="nexus-brand-mark"><AppWindow size={17}/></span><b>NEXUS</b><span>Cloud Desktop</span></div>
      <div className="nexus-desktop-cloud"><Cloud size={14}/> BIGFISH cloud workspace <i/></div>
    </div>

    <div className="nexus-desktop-area" ref={desktopRef} onPointerDown={() => setStartOpen(false)}>
      <div className="nexus-desktop-icons" onPointerDown={event => event.stopPropagation()}>
        {APP_ORDER.map(id => {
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
            {item.id === "settings" && <SettingsApp wallpaper={wallpaper} preferenceStatus={preferenceStatus} onWallpaperChange={changeWallpaper}/>}
            {item.id === "system" && <SystemInfoApp/>}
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

function CloudFilesApp({ apiBase, token, onOpenCode }: { apiBase: string; token: string; onOpenCode: () => void }) {
  const [files, setFiles] = useState<Array<{ path: string; content: string; updated_at?: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    fetch(apiBase + "/v1/nexus/files", {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error(response.status === 401 ? "Your session needs to be refreshed." : "Cloud file storage is not available yet.");
      return response.json() as Promise<{ files?: Array<{ path: string; content: string; updated_at?: string }> }>;
    }).then(data => {
      if (!controller.signal.aborted) setFiles(Array.isArray(data.files) ? data.files : []);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load cloud files.");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [apiBase, token]);
  return <div className="nexus-files-app">
    <div className="nexus-app-intro"><div><div className="nexus-app-eyebrow">YOUR BIGFISH ACCOUNT</div><h2>Cloud Files</h2><p>Files saved from Code Studio are stored online in your personal workspace.</p></div><button onClick={onOpenCode}><Code2 size={15}/> Open Code Studio</button></div>
    {loading ? <div className="nexus-files-state">Loading your cloud files…</div> : error ? <div className="nexus-files-state error">{error}</div> : files.length === 0 ? <div className="nexus-files-state">No cloud files saved yet. Open Code Studio and press Save to upload your starter workspace.</div> :
      <div className="nexus-cloud-file-list">{files.map(file => <div className="nexus-cloud-file" key={file.path}><span><FileText size={17}/></span><div><b>{file.path}</b><small>{new TextEncoder().encode(file.content).byteLength.toLocaleString()} bytes · Cloud storage</small></div></div>)}</div>}
    <div className="nexus-files-foot"><Cloud size={14}/> Private to your signed-in BIGFISH workspace</div>
  </div>;
}

function SettingsApp({ wallpaper, preferenceStatus, onWallpaperChange }: { wallpaper: Wallpaper; preferenceStatus: "loading" | "synced" | "saving" | "local-only"; onWallpaperChange: (value: Wallpaper) => void }) {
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
