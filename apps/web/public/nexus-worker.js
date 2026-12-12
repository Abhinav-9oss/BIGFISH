// User JavaScript runs in a short-lived, local-only worker.
// The response CSP is the primary boundary: connect-src 'none', no imports,
// no DOM, no storage, and no embedding or form submission.
for (const api of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "WebTransport", "importScripts", "indexedDB", "caches", "BroadcastChannel"]) {
  try {
    Object.defineProperty(self, api, { value: undefined, writable: false, configurable: false });
  } catch {
    // The response CSP remains the enforcement boundary if a browser exposes
    // a non-configurable implementation of one of these APIs.
  }
}

const nativePostMessage = self.postMessage.bind(self);
const MAX_OUTPUT_MESSAGES = 80;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_MESSAGE_CHARS = 2000;
let outputMessages = 0;
let outputBytes = 0;

function emit(type, value) {
  if (!["log", "warn", "console_error", "fatal", "done"].includes(type)) return;
  const text = String(value).slice(0, MAX_MESSAGE_CHARS);
  if (type !== "done" && type !== "fatal") {
    const size = text.length * 2;
    if (outputMessages >= MAX_OUTPUT_MESSAGES || outputBytes + size > MAX_OUTPUT_BYTES) return;
    outputMessages += 1;
    outputBytes += size;
  }
  nativePostMessage({ type, value: text });
}

// User code can access the worker global, so guard the public message channel
// as well as console methods. It can never manufacture trusted control events.
try {
  Object.defineProperty(self, "postMessage", {
    value: (...args) => {
      let value;
      try {
        value = args.length ? args[0] : "undefined";
        const text = typeof value === "string" ? value : safeFormat(value);
        emit("log", text);
      } catch {
        emit("log", "[Unserializable message]");
      }
    },
    writable: false,
    configurable: false,
  });
} catch {
  // If the browser does not permit replacing the public method, the main
  // thread still accepts only bounded, validated message shapes.
}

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

nativePostMessage({ type: "ready" });

self.onmessage = async (event) => {
  const source = event.data && typeof event.data.source === "string" ? event.data.source : "";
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
      '"use strict"; return (async () => {\\n' + source + "\\n})();",
    );
    await execute(safeConsole);
    emit("done", "Execution completed.");
  } catch (error) {
    emit("fatal", error && error.message ? error.message : String(error));
  }
};
