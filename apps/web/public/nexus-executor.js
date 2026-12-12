// This document is loaded in an iframe sandboxed without allow-same-origin.
// Its opaque origin prevents user code from reaching the NEXUS IndexedDB origin.
let hasStarted = false;
window.addEventListener("message", async (event) => {
  if (event.source !== parent || hasStarted || !event.ports || event.ports.length !== 1) return;
  hasStarted = true;
  const outputPort = event.ports[0];
  const source = event.data && typeof event.data.source === "string" ? event.data.source : "";
  const MAX_OUTPUT_MESSAGES = 80;
  const MAX_OUTPUT_BYTES = 64 * 1024;
  const MAX_MESSAGE_CHARS = 2000;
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
  const safeFormat = (value) => {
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
  };
  const formatArgs = values => values.slice(0, 10).map(safeFormat).join(" ");
  const safeConsole = Object.freeze({
    log: (...values) => emit("log", formatArgs(values)),
    info: (...values) => emit("log", formatArgs(values)),
    warn: (...values) => emit("warn", formatArgs(values)),
    error: (...values) => emit("console_error", formatArgs(values)),
  });

  try {
    const execute = new Function("console", '"use strict"; return (async () => {\n' + source + "\n})();");
    await execute(safeConsole);
    emit("done", "Execution completed.");
  } catch (error) {
    emit("fatal", error && error.message ? error.message : String(error));
  } finally {
    outputPort.close();
  }
}, { once: false });
