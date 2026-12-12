// Keep user code inside a local-only worker sandbox. The worker response also
// applies a CSP with connect-src 'none' and script-src 'unsafe-eval'.
for (const api of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport", "importScripts", "indexedDB", "caches", "BroadcastChannel"]) {
  try {
    Object.defineProperty(self, api, { value: undefined, writable: false, configurable: false });
  } catch {
    // The response CSP remains the enforcement boundary if a browser exposes
    // a non-configurable implementation of one of these APIs.
  }
}

self.onmessage = async (event) => {
  const source = event.data && typeof event.data.source === "string" ? event.data.source : "";
  self.postMessage({ type: "ready" });

  let outputCount = 0;
  const send = (type, value) => {
    if (type === "log" || type === "warn" || type === "console_error" || type === "fatal") {
      if (outputCount >= 80) return;
      outputCount += 1;
    }
    self.postMessage({ type, value: String(value).slice(0, 2000) });
  };
  const format = (value) => {
    if (typeof value === "string") return value;
    try {
      const serialized = JSON.stringify(value);
      return serialized === undefined ? String(value) : serialized;
    } catch {
      return String(value);
    }
  };
  const safeConsole = {
    log: (...values) => send("log", values.map(format).join(" ")),
    info: (...values) => send("log", values.map(format).join(" ")),
    warn: (...values) => send("warn", values.map(format).join(" ")),
    error: (...values) => send("console_error", values.map(format).join(" ")),
  };

  try {
    const execute = new Function(
      "console",
      '"use strict"; return (async () => {\n' + source + "\n})();",
    );
    await execute(safeConsole);
    send("done", "Execution completed.");
  } catch (error) {
    send("fatal", error && error.message ? error.message : String(error));
  }
};
