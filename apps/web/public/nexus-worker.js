// User JavaScript runs in a short-lived, local-only worker.
// Output travels over a private MessagePort captured by this handler; user code
// cannot access that port or forge trusted completion messages.
for (const api of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport", "importScripts", "indexedDB", "caches", "BroadcastChannel"]) {
  try {
    Object.defineProperty(self, api, { value: undefined, writable: false, configurable: false });
  } catch {
    // The response CSP remains the enforcement boundary if a browser exposes
    // a non-configurable implementation of one of these APIs.
  }
}

const MAX_OUTPUT_MESSAGES = 80;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_MESSAGE_CHARS = 2000;

function safeFormat(value) {
  if (typeof value === "string") return value.slice(0, MAX_MESSAGE_CHARS);
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return String(value).slice(0, MAX_MESSAGE_CHARS);
  let visited = 0;
  try {
    const serialized = JSON.stringify(value, (key, item) => {
      visited += 1;
      if (visited > 100) throw new Error("Output serialization limit");
      return typeof item === "string" ? item.slice(0, 500) : item;
    });
    return (serialized === undefined ? String(value) : serialized).slice(0, MAX_MESSAGE_CHARS);
  } catch {
    return "[Object output truncated]";
  }
}

self.onmessage = async (event) => {
  const data = event.data;
  const source = data && typeof data.source === "string" ? data.source : "";
  const outputPort = data && data.outputPort;
  if (!outputPort || typeof outputPort.postMessage !== "function") return;

  let outputMessages = 0;
  let outputBytes = 0;
  const emit = (type, value) => {
    if (!["log", "warn", "console_error", "fatal", "done"].includes(type)) return;
    const text = String(value).slice(0, MAX_MESSAGE_CHARS);
    if (type !== "done" && type !== "fatal") {
      const size = text.length * 2;
      if (outputMessages >= MAX_OUTPUT_MESSAGES || outputBytes + size > MAX_OUTPUT_BYTES) return;
      outputMessages += 1;
      outputBytes += size;
    }
    outputPort.postMessage({ type, value: text });
  };

  // The ordinary worker-global channel is not the trusted UI transport.
  // Disabling it prevents direct user postMessage() calls from impersonating
  // protocol messages or flooding the parent window.
  try {
    Object.defineProperty(self, "postMessage", {
      value: () => undefined,
      writable: false,
      configurable: false,
    });
  } catch {
    // The UI listens only to outputPort, never to the worker-global channel.
  }

  const formatArgs = (values) => {
    const parts = values.slice(0, 10).map(safeFormat);
    if (values.length > 10) parts.push("[additional arguments omitted]");
    return parts.join(" ");
  };
  const safeConsole = Object.freeze({
    log: (...values) => emit("log", formatArgs(values)),
    info: (...values) => emit("log", formatArgs(values)),
    warn: (...values) => emit("warn", formatArgs(values)),
    error: (...values) => emit("console_error", formatArgs(values)),
  });

  try {
    const execute = new Function(
      "console",
      '"use strict"; return (async () => {\n' + source + "\n})();",
    );
    await execute(safeConsole);
    emit("done", "Execution completed.");
  } catch (error) {
    emit("fatal", error && error.message ? error.message : String(error));
  }
};
