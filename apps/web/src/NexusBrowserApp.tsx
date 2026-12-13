import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent, type MouseEvent, type WheelEvent } from "react";
import { Camera, Globe2, Instagram, LoaderCircle, LogIn, Music2, RefreshCw, ShieldCheck, X, Youtube } from "lucide-react";

type AuthStatus = "checking" | "signed-out" | "ready" | "forbidden" | "error";
type Props = { apiBase: string; token: string; authStatus: AuthStatus; userId: string; onSignIn: () => void };
type BrowserAction =
  | { kind: "click"; x: number; y: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: string }
  | { kind: "scroll"; deltaX: number; deltaY: number };

const QUICK_APPS = [
  { id: "youtube", title: "YouTube", url: "https://www.youtube.com/", icon: Youtube },
  { id: "instagram", title: "Instagram", url: "https://www.instagram.com/", icon: Instagram },
  { id: "tiktok", title: "TikTok", url: "https://www.tiktok.com/", icon: Music2 },
  { id: "snapchat", title: "Snapchat", url: "https://web.snapchat.com/", icon: Camera },
];

export default function NexusBrowserApp({ apiBase, token, authStatus, userId, onSignIn }: Props) {
  const [sessionId, setSessionId] = useState("");
  const [address, setAddress] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [status, setStatus] = useState("Browser session not started");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessionGeneration, setSessionGeneration] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const imageUrlRef = useRef("");
  const pollFailuresRef = useRef(0);

  const api = useCallback(async (path: string, body?: unknown, image = false) => {
    const response = await fetch(apiBase + path, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(image ? { Accept: "image/png" } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store",
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(data.error || "Browser request failed (" + response.status + ")");
    }
    return image ? response.blob() : response.json();
  }, [apiBase, token]);

  const handleExpiredSession = useCallback((reason: unknown) => {
    const message = reason instanceof Error ? reason.message : "";
    if (message !== "BROWSER_SESSION_EXPIRED" && message !== "BROWSER_SESSION_NOT_FOUND"
        && message !== "BROWSER_RUNTIME_UNAVAILABLE") return false;
    sessionStorage.removeItem("nexus.browser.session." + userId);
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
    imageUrlRef.current = "";
    setSessionId("");
    setImageUrl("");
    setStatus(message === "BROWSER_RUNTIME_UNAVAILABLE" ? "Browser unavailable" : "Browser session expired");
    setError(message === "BROWSER_RUNTIME_UNAVAILABLE"
      ? "The browser runtime is reconnecting. Start a fresh session when it is available."
      : "Your secure browser session ended. Start a new session to continue.");
    return true;
  }, [userId]);

  const refreshFrame = useCallback(async (id: string) => {
    const blob = await api("/v1/browser/sessions/" + encodeURIComponent(id) + "/screenshot", undefined, true) as Blob;
    const nextUrl = URL.createObjectURL(blob);
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
    imageUrlRef.current = nextUrl;
    setImageUrl(nextUrl);
    if (pollFailuresRef.current >= 3) {
      setError("");
      setStatus("Browser reconnected");
    }
    pollFailuresRef.current = 0;
  }, [api]);

  useEffect(() => {
    if (authStatus !== "ready" || !token || !userId) return;
    let cancelled = false;
    const key = "nexus.browser.session." + userId;
    const start = async () => {
      pollFailuresRef.current = 0;
      setError("");
      setSessionId("");
      if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
      imageUrlRef.current = "";
      setImageUrl("");
      setStatus("Connecting to secure browser runtime…");
      try {
        let id = sessionStorage.getItem(key) || "";
        if (id) {
          try { await api("/v1/browser/sessions/" + encodeURIComponent(id) + "/inspect"); }
          catch { sessionStorage.removeItem(key); id = ""; }
        }
        if (!id) {
          const created = await api("/v1/browser/sessions") as { session?: { id?: string } };
          id = created.session?.id || "";
          if (!id) throw new Error("Browser runtime did not return a session.");
          sessionStorage.setItem(key, id);
        }
        if (cancelled) return;
        setSessionId(id);
        setStatus("Browser ready · screenshot view · click and type");
        await refreshFrame(id);
      } catch (reason) {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : "Could not start the browser.");
          setStatus("Browser unavailable");
        }
      }
    };
    void start();
    return () => { cancelled = true; };
  }, [api, authStatus, refreshFrame, token, userId, sessionGeneration]);

  useEffect(() => {
    if (!sessionId) return;
    const timer = window.setInterval(() => {
      if (busyRef.current) return;
      void refreshFrame(sessionId).catch((reason: unknown) => {
        if (handleExpiredSession(reason)) return;
        pollFailuresRef.current += 1;
        if (pollFailuresRef.current >= 3) {
          setStatus("Browser connection interrupted");
          setError(reason instanceof Error ? reason.message : "The browser connection could not be refreshed.");
        }
      });
    }, 1200);
    return () => window.clearInterval(timer);
  }, [handleExpiredSession, refreshFrame, sessionId]);

  useEffect(() => () => {
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
  }, []);

  const perform = useCallback(async (action: BrowserAction) => {
    if (!sessionId || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await api("/v1/browser/sessions/" + encodeURIComponent(sessionId) + "/input", action);
      await refreshFrame(sessionId);
      setError("");
    } catch (reason) {
      if (!handleExpiredSession(reason)) setError(reason instanceof Error ? reason.message : "Browser input failed.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [api, handleExpiredSession, refreshFrame, sessionId]);

  const navigate = useCallback(async (target: string) => {
    if (!sessionId) return;
    let url: URL;
    try { url = new URL(/^https?:\/\//i.test(target) ? target : "https://" + target); }
    catch { setError("Enter a valid website address."); return; }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      setError("Only HTTP and HTTPS websites are supported.");
      return;
    }
    setAddress(url.href);
    setError("");
    setStatus("Loading " + url.hostname + "…");
    setBusy(true);
    busyRef.current = true;
    try {
      await api("/v1/browser/sessions/" + encodeURIComponent(sessionId) + "/navigate", { url: url.href });
      await refreshFrame(sessionId);
      setStatus("Connected · " + url.hostname);
    } catch (reason) {
      if (!handleExpiredSession(reason)) {
        setError(reason instanceof Error ? reason.message : "Could not open this website.");
        setStatus("Navigation failed");
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [api, handleExpiredSession, refreshFrame, sessionId]);

  const submitAddress = (event: FormEvent) => { event.preventDefault(); void navigate(address); };
  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!imageUrl || !stageRef.current) return;
    const target = stageRef.current.querySelector("img");
    if (!target) return;
    const rect = target.getBoundingClientRect();
    const x = Math.max(0, Math.min(1279, (event.clientX - rect.left) / rect.width * 1280));
    const y = Math.max(0, Math.min(799, (event.clientY - rect.top) / rect.height * 800));
    stageRef.current.focus();
    void perform({ kind: "click", x, y });
  };
  const handleKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      const shortcutMap: Record<string, string> = {
        a: "Control+A", z: "Control+Z", y: "Control+Y",
        ArrowLeft: "Control+ArrowLeft", ArrowRight: "Control+ArrowRight",
        Backspace: "Control+Backspace",
      };
      const shortcut = shortcutMap[event.key.length === 1 ? event.key.toLowerCase() : event.key];
      if (shortcut) { event.preventDefault(); void perform({ kind: "key", key: shortcut }); }
      return;
    }
    if (event.key.length === 1) {
      event.preventDefault();
      void perform({ kind: "text", text: event.key });
      return;
    }
    const keyMap: Record<string, string> = {
      Enter: "Enter", Tab: event.shiftKey ? "Shift+Tab" : "Tab", Escape: "Escape", Backspace: "Backspace",
      Delete: "Delete", ArrowUp: "ArrowUp", ArrowDown: "ArrowDown",
      ArrowLeft: "ArrowLeft", ArrowRight: "ArrowRight", Home: "Home",
      End: "End", PageUp: "PageUp", PageDown: "PageDown", " ": "Space",
    };
    const key = keyMap[event.key];
    if (key) { event.preventDefault(); void perform({ kind: "key", key }); }
  };
  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const text = event.clipboardData.getData("text/plain");
    if (!text) return;
    event.preventDefault();
    if (text.length > 2000) {
      setError("Paste is limited to 2,000 characters at a time.");
      return;
    }
    void perform({ kind: "text", text });
  };
  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    void perform({ kind: "scroll", deltaX: Math.max(-1200, Math.min(1200, event.deltaX)), deltaY: Math.max(-1200, Math.min(1200, event.deltaY)) });
  };
  const endSession = async () => {
    if (!sessionId) return;
    try { await api("/v1/browser/sessions/" + encodeURIComponent(sessionId) + "/close"); } catch { /* runtime TTL is cleanup fallback */ }
    sessionStorage.removeItem("nexus.browser.session." + userId);
    setSessionId("");
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
    imageUrlRef.current = "";
    setImageUrl("");
    setError("");
    setStatus("Browser session ended");
  };

  if (authStatus === "checking") return <div className="nx-browser"><div className="nx-browser-login"><LoaderCircle size={25}/><h2>Checking secure sign-in</h2><p>Verifying your NEXUS browser access.</p></div></div>;
  if (authStatus === "signed-out" || authStatus === "error") return <div className="nx-browser"><div className="nx-browser-login"><Globe2 size={30}/><h2>Sign in to NEXUS Browser</h2><p>Your local files and desktop stay available without an account. The remote browser needs a verified BIGFISH account so sessions stay private to your workspace.</p><button onClick={onSignIn}><LogIn size={14}/> Secure sign-in</button></div></div>;
  if (authStatus === "forbidden") return <div className="nx-browser"><div className="nx-browser-login"><ShieldCheck size={30}/><h2>Browser access restricted</h2><p>This browser runtime is currently limited to workspace owners and administrators.</p></div></div>;

  return <div className="nx-browser">
    <div className="nx-browser-toolbar">
      <form className="nx-browser-address" onSubmit={submitAddress}>
        <input aria-label="Website address" value={address} onChange={event => setAddress(event.target.value)} placeholder="Enter a website address"/>
        <button type="submit" disabled={!sessionId || busy}><Globe2 size={14}/> Go</button>
      </form>
      <button title="Refresh page" onClick={() => { if (sessionId && address) { void navigate(address); } }} disabled={!sessionId || busy}><RefreshCw size={14}/></button>
    </div>
    <div className="nx-browser-launchers">
      {QUICK_APPS.map(item => { const Icon = item.icon; return <button key={item.id} onClick={() => void navigate(item.url)} disabled={!sessionId || busy}><Icon size={15}/><strong>{item.title}</strong></button>; })}
    </div>
    <div className="nx-browser-status">{busy ? "Working…" : status}</div>
    {error && <div className="nx-browser-error">{error}</div>}
    {((!sessionId && ["Browser unavailable", "Browser session ended", "Browser session expired"].includes(status)) || status === "Browser connection interrupted") && <button className="nx-browser-restart" onClick={() => setSessionGeneration(value => value + 1)} disabled={busy}><RefreshCw size={13}/> Reconnect browser</button>}
    <div className="nx-browser-stage" ref={stageRef} tabIndex={0} aria-label="Remote browser viewport. Click to interact and type using your keyboard." onClick={handleClick} onKeyDown={handleKey} onPaste={handlePaste} onWheel={handleWheel}>
      {imageUrl ? <img src={imageUrl} alt="Live NEXUS browser view" draggable={false}/> : <div className="nx-browser-empty"><strong>{sessionId ? "Browser is ready" : "Starting secure browser…"}</strong>{sessionId ? "Choose YouTube, Instagram, TikTok or Snapchat above, or enter a website address." : "The browser session will appear here when the runtime connects."}</div>}
    </div>
    <div className="nx-browser-session-actions"><small><ShieldCheck size={12}/> Private session · temporary storage · provider limits apply · audio streaming not enabled yet</small><button onClick={() => void endSession()} disabled={!sessionId}><X size={13}/> End session</button></div>
  </div>;
}
