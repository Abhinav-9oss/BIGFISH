import { useState, type FormEvent } from "react";
import { Camera, ExternalLink, Globe2, Instagram, Music2, RefreshCw, Youtube } from "lucide-react";

const QUICK_APPS = [
  { id: "youtube", title: "YouTube", url: "https://www.youtube.com/", icon: Youtube },
  { id: "instagram", title: "Instagram", url: "https://www.instagram.com/", icon: Instagram },
  { id: "tiktok", title: "TikTok", url: "https://www.tiktok.com/", icon: Music2 },
  { id: "snapchat", title: "Snapchat", url: "https://web.snapchat.com/", icon: Camera },
];

function normalizeAddress(value: string): string | null {
  const candidate = /^https?:\/\//i.test(value.trim()) ? value.trim() : "https://" + value.trim();
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password || parsed.origin === window.location.origin) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Free, client-side browser surface. It embeds sites directly in the user's
 * browser; it does not create a remote browser, VM, container or cloud session.
 * Sites that prohibit framing must be opened in the user's normal browser tab.
 */
export default function NexusBrowserApp() {
  const [address, setAddress] = useState("");
  const [activeUrl, setActiveUrl] = useState("about:blank");
  const [frameKey, setFrameKey] = useState(0);
  const [status, setStatus] = useState("Ready · choose a website");
  const [error, setError] = useState("");

  const navigate = (value: string) => {
    const url = normalizeAddress(value);
    if (!url) {
      setError("Enter a valid HTTPS website address.");
      return;
    }
    setError("");
    setAddress(url);
    setActiveUrl(url);
    setFrameKey(current => current + 1);
    setStatus("Trying to open " + new URL(url).hostname + " inside NEXUS…");
  };

  const submitAddress = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    navigate(address);
  };

  const openExternal = () => {
    // This runs only from a user click; no automatic popups are created.
    if (activeUrl !== "about:blank") window.open(activeUrl, "_blank", "noopener,noreferrer");
  };

  return <div className="nx-browser">
    <div className="nx-browser-toolbar">
      <form className="nx-browser-address" onSubmit={submitAddress}>
        <input aria-label="Website address" value={address} onChange={event => setAddress(event.target.value)} placeholder="Enter a website address" />
        <button type="submit"><Globe2 size={14}/> Go</button>
      </form>
      <button title="Reload website" onClick={() => { setFrameKey(current => current + 1); setStatus("Reloading website…"); }}><RefreshCw size={14}/></button>
      <button title="Open in normal browser tab" onClick={openExternal} disabled={activeUrl === "about:blank"}><ExternalLink size={14}/> Open tab</button>
    </div>
    <div className="nx-browser-launchers">
      {QUICK_APPS.map(item => { const Icon = item.icon; return <button key={item.id} onClick={() => navigate(item.url)}><Icon size={15}/><strong>{item.title}</strong></button>; })}
    </div>
    <div className="nx-browser-status" role="status">{status}</div>
    {error && <div className="nx-browser-error" role="alert">{error}</div>}
    <div className="nx-browser-stage">
      <iframe
        key={frameKey}
        title="NEXUS local web browser"
        src={activeUrl}
        className="nx-browser-frame"
        loading="eager"
        referrerPolicy="no-referrer"
        sandbox="allow-forms allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        allow="autoplay; fullscreen; picture-in-picture"
        onLoad={() => setStatus("Page response loaded · site framing permissions may still limit display")}
      />
    </div>
    <div className="nx-browser-session-actions">
      <small><Globe2 size={12}/> Runs directly in your browser · no cloud computer · no paid browser service</small>
      <button onClick={openExternal} disabled={activeUrl === "about:blank"}><ExternalLink size={13}/> Open in browser tab</button>
    </div>
    <p className="nx-hint">Some websites block embedded views or third-party cookies. If the page is blank or sign-in does not work, use “Open tab”. NEXUS does not bypass website restrictions.</p>
  </div>;
}
