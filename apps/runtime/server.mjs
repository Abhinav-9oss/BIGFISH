import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.LOCAL_RUNTIME_TOKEN || "";
const OLLAMA_URL = (process.env.OLLAMA_BASE_URL || "http://ollama:11434").replace(/\/+$/, "");
const MODEL_IDS = (process.env.LOCAL_MODEL_IDS || process.env.OLLAMA_MODEL || "qwen2.5:3b")
  .split(",").map((value) => value.trim()).filter(Boolean);
const MAX_CONCURRENCY = Math.max(1, Math.min(2, Number(process.env.MAX_CONCURRENCY || 1)));
const MAX_BODY_BYTES = 96 * 1024;
let active = 0;

if (TOKEN.length < 32) {
  console.error("LOCAL_RUNTIME_TOKEN must contain at least 32 characters.");
  process.exit(1);
}
if (MODEL_IDS.length === 0) {
  console.error("Configure at least one LOCAL_MODEL_IDS entry.");
  process.exit(1);
}

function send(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}
function authorized(req) {
  const value = req.headers.authorization || "";
  const supplied = value.startsWith("Bearer ") ? value.slice(7) : "";
  if (supplied.length !== TOKEN.length) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(TOKEN));
}
async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function ollamaHealth() {
  const response = await fetch(OLLAMA_URL + "/api/tags", { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error("OLLAMA_UNAVAILABLE");
  const payload = await response.json();
  const installed = Array.isArray(payload.models) ? payload.models.map((model) => model.name) : [];
  const modelIds = MODEL_IDS.filter((model) => installed.includes(model) || installed.includes(model + ":latest"));
  return { ready: modelIds.length > 0, modelIds, availableMemoryMb: undefined };
}

const server = http.createServer(async (req, res) => {
  if (!authorized(req)) return send(res, 401, { error: "UNAUTHORIZED" });
  if (req.method === "GET" && req.url === "/health") {
    try {
      const health = await ollamaHealth();
      return send(res, health.ready ? 200 : 503, health);
    } catch {
      return send(res, 503, { ready: false, modelIds: [] });
    }
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    if (active >= MAX_CONCURRENCY) return send(res, 429, { error: "RUNTIME_BUSY" });
    active += 1;
    try {
      const body = await readJson(req);
      if (!MODEL_IDS.includes(body.model)) return send(res, 403, { error: "MODEL_NOT_ALLOWED" });
      if (!Array.isArray(body.messages) || body.messages.length > 30) return send(res, 400, { error: "INVALID_MESSAGES" });
      const maxTokens = Number.isInteger(body.max_tokens) ? Math.min(2048, Math.max(1, body.max_tokens)) : 512;
      const upstream = await fetch(OLLAMA_URL + "/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: body.model, messages: body.messages, max_tokens: maxTokens, stream: false }),
        signal: AbortSignal.timeout(60000),
      });
      const payload = await upstream.json().catch(() => ({}));
      return send(res, upstream.status, payload);
    } catch (error) {
      return send(res, error instanceof Error && error.message === "BODY_TOO_LARGE" ? 413 : 502, {
        error: error instanceof Error ? error.message : "RUNTIME_UPSTREAM_FAILED",
      });
    } finally {
      active -= 1;
    }
  }
  return send(res, 404, { error: "NOT_FOUND" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(JSON.stringify({ event: "bigfish.local_runtime.started", port: PORT, models: MODEL_IDS, concurrency: MAX_CONCURRENCY }));
});
