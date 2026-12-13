import { useMemo, useState } from "react";
import { BookOpen, Search, ShieldCheck, Sparkles } from "lucide-react";

const KNOWLEDGE = [
  { category: "Getting started", title: "What NEXUS PC is", tags: "desktop local browser cloud", body: "NEXUS PC is a desktop-style workspace running inside your existing web browser. It is not a separate Windows or Linux computer. Your files, settings and code workspace are stored locally in this browser profile." },
  { category: "Files", title: "Protect your workspace", tags: "files backup export import indexeddb", body: "Use File Manager to create, rename, organize, import and download files. Open Settings and export a workspace backup regularly. Keep the downloaded backup somewhere safe. Clearing this browser's site data can erase local workspace files." },
  { category: "Files", title: "Move work between devices", tags: "backup transfer chromebook device", body: "Export a NEXUS JSON backup on the first device, transfer that file using a method you trust, then import it from Settings on the second device. NEXUS does not automatically sync local files between devices." },
  { category: "Code Studio", title: "Run JavaScript safely", tags: "javascript code editor sandbox", body: "Code Studio runs JavaScript in a restricted sandbox. It is intended for learning and small experiments, not a full terminal, Node.js environment, Linux shell or unrestricted development server. The sandbox cannot access your NEXUS files or make network requests." },
  { category: "Browser", title: "Why some websites do not appear", tags: "iframe browser youtube instagram tiktok snapchat x-frame-options csp", body: "NEXUS Browser loads websites directly in an embedded frame. A website can refuse embedding through its Content-Security-Policy or X-Frame-Options headers. Third-party cookie restrictions can also affect sign-in. This is controlled by the website and browser, not a NEXUS bug. Use Open tab when a site blocks the embedded view." },
  { category: "Browser", title: "Keep accounts secure", tags: "login privacy password security", body: "Sign in only on the real website domain. Check the address before entering a password. Do not share one-time codes, passwords or recovery links. If a site behaves unexpectedly in an embedded frame, open its official website in a normal browser tab." },
  { category: "Performance", title: "Improve Chromebook performance", tags: "chromebook speed memory tabs performance", body: "Close unused NEXUS windows and heavy browser tabs, avoid loading many video pages at once, and reload a page if it becomes unresponsive. NEXUS shares the Chromebook's available memory and CPU with other browser tabs." },
  { category: "Troubleshooting", title: "Local files are missing", tags: "files missing storage clear site data indexeddb", body: "First check that you are using the same browser profile and website address. If browser site data was cleared or you switched profiles, local files may no longer be available. Restore the latest JSON backup from Settings if you have one." },
  { category: "Troubleshooting", title: "The browser window is blank", tags: "blank iframe blocked website open tab", body: "Try the Open tab button. Many services intentionally block iframes or require first-party cookies. NEXUS cannot override those website security rules, and opening a tab is the supported fallback." },
  { category: "Privacy", title: "Understand local storage", tags: "privacy indexeddb local storage data", body: "NEXUS stores workspace files and desktop preferences in IndexedDB in the current browser profile. This is local browser storage, not encrypted cloud backup. Anyone with access to the same unlocked browser profile may be able to access that local data." },
];

export default function NexusGuideApp() {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("All");
  const categories = ["All", ...Array.from(new Set(KNOWLEDGE.map(item => item.category)))];
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return KNOWLEDGE.filter(item =>
      (category === "All" || item.category === category)
      && (!term || (item.title + " " + item.tags + " " + item.body).toLowerCase().includes(term))
    );
  }, [category, query]);

  return <section className="nx-guide">
    <header className="nx-guide-header">
      <div><Sparkles size={20}/><div><h2>NEXUS Knowledge</h2><p>Built-in offline help and practical guides</p></div></div>
      <span><ShieldCheck size={13}/> Local library</span>
    </header>
    <label className="nx-guide-search"><Search size={15}/><input aria-label="Search NEXUS knowledge" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search guides, files, browser, security…"/></label>
    <nav className="nx-guide-categories" aria-label="Knowledge categories">
      {categories.map(item => <button key={item} className={category === item ? "active" : ""} onClick={() => setCategory(item)}>{item}</button>)}
    </nav>
    <div className="nx-guide-results" aria-live="polite">
      {filtered.map(item => <article className="nx-guide-card" key={item.title}>
        <small>{item.category}</small><h3>{item.title}</h3><p>{item.body}</p>
      </article>)}
      {filtered.length === 0 && <p className="nx-guide-empty">No guides match that search. Try another word.</p>}
    </div>
    <footer className="nx-guide-foot"><BookOpen size={13}/> This is a curated offline knowledge pack, not a trained AI model. New guides can be added without cloud services.</footer>
  </section>;
}
