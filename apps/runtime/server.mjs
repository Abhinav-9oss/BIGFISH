import http from "node:http";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, readdir, realpath, lstat, open } from "node:fs/promises";
import { dirname, join } from "node:path";

const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.LOCAL_RUNTIME_TOKEN || "";
const OLLAMA_URL = (process.env.OLLAMA_BASE_URL || "http://ollama:11434").replace(/\/+$/, "");
const MODEL_IDS = (process.env.LOCAL_MODEL_IDS || process.env.OLLAMA_MODEL || "qwen2.5:3b")
  .split(",").map((value) => value.trim()).filter(Boolean);
const configuredConcurrency = Number(process.env.MAX_CONCURRENCY ?? "1");
const MAX_CONCURRENCY = Number.isFinite(configuredConcurrency)
  ? Math.max(1, Math.min(2, Math.floor(configuredConcurrency)))
  : 1;
const MAX_BODY_BYTES = 96 * 1024;
const CHECKPOINT_ROOT = process.env.CHECKPOINT_DIR || "/var/lib/bigfish";
const STATE_FILE = join(CHECKPOINT_ROOT, "runtime-checkpoints.json");
const WORKSPACE_ROOT = join(CHECKPOINT_ROOT, "workspaces");
const MAX_TERMINAL_OUTPUT = 8000;
const MAX_TERMINAL_FILE_BYTES = 64 * 1024;
const MAX_WORKSPACE_ENTRIES = 500;
let active = 0;
const activeTerminalSessions = new Set();
let state = { runtimeId: process.env.RUNTIME_ID || randomUUID(), runtimeVersion: "1.1.0", modelIds: MODEL_IDS,
  queuedTaskIds: [], status: "offline", capturedAt: Date.now(), terminalSessions: {} };
let stateWrite = Promise.resolve();
async function loadState() {
  try {
    const saved = JSON.parse(await readFile(STATE_FILE, "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      state = { ...state, runtimeId: typeof saved.runtimeId === "string" ? saved.runtimeId : state.runtimeId,
        runtimeVersion: "1.1.0", modelIds: MODEL_IDS,
        queuedTaskIds: Array.isArray(saved.queuedTaskIds) ? saved.queuedTaskIds.filter(x => typeof x === "string").slice(0, 100) : [],
        status: "offline", capturedAt: Date.now(),
        terminalSessions: saved.terminalSessions && typeof saved.terminalSessions === "object" && !Array.isArray(saved.terminalSessions)
          ? saved.terminalSessions : {} };
      for (const [id, session] of Object.entries(state.terminalSessions)) {
        if (session && typeof session === "object") state.terminalSessions[id] = { ...session, interrupted: true };
      }
    }
  } catch (error) { if (error?.code !== "ENOENT") throw error; }
}
function persistState() {
  state.capturedAt = Date.now();
  const snapshot = JSON.stringify(state);
  stateWrite = stateWrite.then(async () => {
    await mkdir(dirname(STATE_FILE), { recursive: true });
    const temporary = STATE_FILE + ".tmp";
    await writeFile(temporary, snapshot, { mode: 0o600 });
    await rename(temporary, STATE_FILE);
  });
  return stateWrite;
}
function validSessionId(value) { return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(value); }
function normalizeTerminalSnapshot(body, sessionId) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
    (body.sessionId !== undefined && body.sessionId !== sessionId) ||
    typeof body.workingDirectory !== "string" || body.workingDirectory.length > 1024 ||
    !["bash", "sh", "zsh", "unknown"].includes(body.shell)) return null;
  return { sessionId, ...(typeof body.workspaceId === "string" ? { workspaceId: body.workspaceId } : {}), workingDirectory: body.workingDirectory, shell: body.shell,
    ...(typeof body.lastCommandId === "string" ? { lastCommandId: body.lastCommandId.slice(0, 120) } : {}),
    ...(typeof body.lastExitCode === "number" || body.lastExitCode === null ? { lastExitCode: body.lastExitCode } : {}),
    ...(typeof body.outputTail === "string" ? { outputTail: body.outputTail.slice(-8000) } : {}),
    interrupted: body.interrupted === true };
}
function normalizeRuntimeSnapshot(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
    (body.runtimeId !== undefined && body.runtimeId !== state.runtimeId) ||
    !Array.isArray(body.queuedTaskIds) || body.queuedTaskIds.length > 100 ||
    !body.queuedTaskIds.every(x => typeof x === "string" && x.length <= 120)) return null;
  return { runtimeId: state.runtimeId, runtimeVersion: "1.1.0", modelIds: MODEL_IDS,
    queuedTaskIds: [...new Set(body.queuedTaskIds)], status: "offline", capturedAt: Date.now(),
    terminalSessions: state.terminalSessions };
}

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

function validWorkspaceId(value) { return typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value); }
function validTerminalId(value) { return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(value); }
function terminalKey(workspaceId, sessionId) { return workspaceId + ":" + sessionId; }
function cleanRelativePath(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.startsWith("/") || raw.includes("\0") || raw.split("/").some(part => part === "..")) throw new Error("INVALID_WORKSPACE_PATH");
  return raw === "." ? "" : raw.replace(/^\.\//, "");
}
async function workspaceDirectory(workspaceId) {
  if (!validWorkspaceId(workspaceId)) throw new Error("INVALID_WORKSPACE");
  await mkdir(WORKSPACE_ROOT, { recursive: true, mode: 0o700 });
  const root = join(WORKSPACE_ROOT, workspaceId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return realpath(root);
}
async function safeExistingPath(root, relative) {
  const target = join(root, cleanRelativePath(relative));
  const actual = await realpath(target);
  if (actual !== root && !actual.startsWith(root + "/")) throw new Error("PATH_OUTSIDE_WORKSPACE");
  return actual;
}
async function safeNewFilePath(root, relative) {
  const clean = cleanRelativePath(relative);
  if (!clean || clean.includes("/")) throw new Error("USE_ONE_PATH_SEGMENT_AT_A_TIME");
  const target = join(root, clean);
  const parent = await realpath(dirname(target));
  if (parent !== root && !parent.startsWith(root + "/")) throw new Error("PATH_OUTSIDE_WORKSPACE");
  try { const existing = await lstat(target); if (existing.isSymbolicLink() || existing.isDirectory()) throw new Error("UNSAFE_FILE_TYPE"); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  return target;
}
async function executeSafeCommand(workspaceId, command) {
  if (typeof command !== "string" || !command.trim() || command.length > 1000) throw new Error("INVALID_COMMAND");
  const line = command.trim();
  if (/[\u0000-\u001f\u007f;&|$<>]/.test(line) || line.includes(String.fromCharCode(96))) throw new Error("SHELL_SYNTAX_DISABLED");
  const match = line.match(/^([a-z]+)(?:\s+([\s\S]*))?$/i);
  if (!match) throw new Error("COMMAND_NOT_ALLOWED");
  const name = match[1].toLowerCase(), arg = (match[2] || "").trim();
  const root = await workspaceDirectory(workspaceId), started = Date.now();
  let output = "";
  if (name === "help") output = "Available commands: help, pwd, ls [path], cat <file>, mkdir <dir>, touch <file>, write <file> <text>, echo <text>, date, whoami";
  else if (name === "pwd") output = "/workspace";
  else if (name === "whoami") output = "bigfish";
  else if (name === "date") output = new Date().toISOString();
  else if (name === "echo") output = arg;
  else if (name === "ls") {
    const target = await safeExistingPath(root, arg || ".");
    if (!(await lstat(target)).isDirectory()) throw new Error("NOT_A_DIRECTORY");
    const entries = await readdir(target, { withFileTypes: true });
    output = entries.map(entry => entry.name + (entry.isDirectory() ? "/" : "")).sort().join("\n") || "(empty directory)";
  } else if (name === "cat") {
    if (!arg) throw new Error("FILE_REQUIRED");
    const target = await safeExistingPath(root, arg), info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("NOT_A_REGULAR_FILE");
    if (info.size > MAX_TERMINAL_FILE_BYTES) throw new Error("FILE_TOO_LARGE");
    output = await readFile(target, "utf8");
  } else if (name === "mkdir") {
    if (!arg) throw new Error("DIRECTORY_REQUIRED");
    const target = await safeNewFilePath(root, arg);
    if ((await readdir(root)).length >= MAX_WORKSPACE_ENTRIES) throw new Error("WORKSPACE_ENTRY_LIMIT");
    await mkdir(target, { mode: 0o700 });
    output = "Created directory " + arg;
  } else if (name === "touch") {
    if (!arg) throw new Error("FILE_REQUIRED");
    const target = await safeNewFilePath(root, arg);
    try { await lstat(target); } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      if ((await readdir(root)).length >= MAX_WORKSPACE_ENTRIES) throw new Error("WORKSPACE_ENTRY_LIMIT");
    }
    const handle = await open(target, "a", 0o600);
    await handle.close();
    output = "Created file " + arg;
  } else if (name === "write") {
    const split = arg.indexOf(" ");
    if (split < 1) throw new Error("USAGE: write <file> <text>");
    const fileName = arg.slice(0, split), content = arg.slice(split + 1);
    if (content.length > MAX_TERMINAL_FILE_BYTES) throw new Error("FILE_TOO_LARGE");
    const target = await safeNewFilePath(root, fileName);
    try { await lstat(target); } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      if ((await readdir(root)).length >= MAX_WORKSPACE_ENTRIES) throw new Error("WORKSPACE_ENTRY_LIMIT");
    }
    await writeFile(target, content, { mode: 0o600 });
    output = "Wrote " + content.length + " characters to " + fileName;
  } else throw new Error("COMMAND_NOT_ALLOWED");
  if (Date.now() - started > 2000) throw new Error("COMMAND_TIME_LIMIT");
  return { output: String(output).slice(-MAX_TERMINAL_OUTPUT), exitCode: 0 };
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
      state.status = health.ready ? "ready" : "offline";
      state.modelIds = health.modelIds;
      await persistState();
      return send(res, health.ready ? 200 : 503, health);
    } catch {
      state.status = "offline";
      state.modelIds = [];
      await persistState();
      return send(res, 503, { ready: false, modelIds: [] });
    }
  }

  if (req.method === "GET" && req.url === "/v1/checkpoints/runtime") {
    return send(res, 200, { runtimeId: state.runtimeId, runtimeVersion: state.runtimeVersion,
      modelIds: state.modelIds, queuedTaskIds: state.queuedTaskIds, status: state.status, capturedAt: state.capturedAt });
  }
  if (req.method === "POST" && req.url === "/v1/checkpoints/runtime") {
    try {
      const body = await readJson(req);
      const next = normalizeRuntimeSnapshot(body);
      if (!next) return send(res, 400, { error: "INVALID_RUNTIME_CHECKPOINT" });
      state = next;
      await persistState();
      return send(res, 200, { saved: true, runtimeId: state.runtimeId, capturedAt: state.capturedAt });
    } catch (error) { return send(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "INVALID_RUNTIME_CHECKPOINT" }); }
  }
  if (req.method === "GET" && req.url === "/v1/terminal/sessions") {
    return send(res, 200, { sessions: Object.values(state.terminalSessions) });
  }
  const terminalMatch = typeof req.url === "string" && req.url.match(/^\/v1\/terminal\/sessions\/([^/]+)\/checkpoint$/);
  let terminalSessionId = "";
  try { terminalSessionId = terminalMatch ? decodeURIComponent(terminalMatch[1]) : ""; } catch {}
  if (terminalMatch && !validSessionId(terminalSessionId)) return send(res, 400, { error: "INVALID_SESSION_ID" });
  if (terminalMatch && req.method === "GET") {
    const session = state.terminalSessions[terminalSessionId];
    return session ? send(res, 200, { session }) : send(res, 404, { error: "SESSION_NOT_FOUND" });
  }
  if (terminalMatch && req.method === "POST") {
    try {
      const body = await readJson(req);
      const session = normalizeTerminalSnapshot(body, terminalSessionId);
      if (!session) return send(res, 400, { error: "INVALID_TERMINAL_CHECKPOINT" });
      state.terminalSessions[session.sessionId] = session;
      await persistState();
      return send(res, 200, { saved: true, session });
    } catch (error) { return send(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "INVALID_TERMINAL_CHECKPOINT" }); }
  }

  if (req.method === "GET" && req.url.startsWith("/v1/terminal/sessions?")) {
    const workspaceId = new URL(req.url, "http://runtime.internal").searchParams.get("workspaceId") || "";
    if (!validWorkspaceId(workspaceId)) return send(res, 400, { error: "INVALID_WORKSPACE" });
    const sessions = Object.values(state.terminalSessions)
      .filter(session => session && session.workspaceId === workspaceId)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 25)
      .map(session => ({ sessionId: session.sessionId, workspaceId, outputTail: session.outputTail || "",
        lastCommandId: session.lastCommandId || null, interrupted: session.interrupted === true, createdAt: session.createdAt || 0 }));
    return send(res, 200, { sessions });
  }
  if (req.method === "POST" && req.url === "/v1/terminal/execute") {
    let body;
    try { body = await readJson(req); } catch (error) { return send(res, error?.message === "BODY_TOO_LARGE" ? 413 : 400, { error: "INVALID_REQUEST_BODY" }); }
    const { workspaceId, sessionId, commandId, command } = body || {};
    if (!validWorkspaceId(workspaceId) || !validTerminalId(sessionId) || typeof commandId !== "string" || !/^[a-zA-Z0-9-]{8,80}$/.test(commandId)) {
      return send(res, 400, { error: "INVALID_TERMINAL_REQUEST" });
    }
    const key = terminalKey(workspaceId, sessionId);
    const session = state.terminalSessions[key] || { sessionId, workspaceId, workingDirectory: "/workspace", shell: "restricted", commandHistory: [], commandResults: {}, interrupted: false, createdAt: Date.now() };
    if (session.commandResults && session.commandResults[commandId]) return send(res, 200, { ...session.commandResults[commandId], duplicate: true });
    if (activeTerminalSessions.has(key)) return send(res, 409, { error: "TERMINAL_SESSION_BUSY" });
    activeTerminalSessions.add(key);
    try {
      const result = await executeSafeCommand(workspaceId, command);
      const record = { commandId, command: command.slice(0, 1000), output: result.output, exitCode: result.exitCode, completedAt: Date.now() };
      session.commandHistory = [...(Array.isArray(session.commandHistory) ? session.commandHistory : []), record].slice(-100);
      session.commandResults = { ...(session.commandResults || {}), [commandId]: record };
      const ids = Object.keys(session.commandResults);
      for (const oldId of ids.slice(0, Math.max(0, ids.length - 100))) delete session.commandResults[oldId];
      session.lastCommandId = commandId; session.lastExitCode = result.exitCode;
      session.outputTail = (String(session.outputTail || "") + "\n$ " + command + "\n" + result.output).slice(-MAX_TERMINAL_OUTPUT);
      session.interrupted = false; state.terminalSessions[key] = session;
      const workspaceKeys = Object.keys(state.terminalSessions)
        .filter(existingKey => existingKey.startsWith(workspaceId + ":"))
        .sort((a, b) => (state.terminalSessions[a].createdAt || 0) - (state.terminalSessions[b].createdAt || 0));
      for (const staleKey of workspaceKeys.slice(0, Math.max(0, workspaceKeys.length - 50))) delete state.terminalSessions[staleKey];
      await persistState();
      return send(res, 200, { ...record, duplicate: false, sessionId });
    } catch (error) { return send(res, 400, { error: error instanceof Error ? error.message : "COMMAND_FAILED" }); }
    finally { activeTerminalSessions.delete(key); }
  }

  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    if (active >= MAX_CONCURRENCY) return send(res, 429, { error: "RUNTIME_BUSY" });
    active += 1;
    try {
      const body = await readJson(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return send(res, 400, { error: "INVALID_REQUEST_BODY" });
      }
      if (typeof body.model !== "string" || !MODEL_IDS.includes(body.model)) {
        return send(res, 403, { error: "MODEL_NOT_ALLOWED" });
      }
      const validMessages = Array.isArray(body.messages)
        && body.messages.length > 0
        && body.messages.length <= 30
        && body.messages.every((message) =>
          message && typeof message === "object" && !Array.isArray(message)
          && ["system", "user", "assistant"].includes(message.role)
          && typeof message.content === "string"
          && message.content.length > 0
          && message.content.length <= 32000
        );
      if (!validMessages) return send(res, 400, { error: "INVALID_MESSAGES" });
      const totalMessageChars = body.messages.reduce((total, message) => total + message.content.length, 0);
      if (totalMessageChars > 80000) return send(res, 413, { error: "MESSAGES_TOO_LARGE" });
      if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > 2048) {
        return send(res, 400, { error: "INVALID_MAX_TOKENS" });
      }
      const maxTokens = body.max_tokens;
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

await loadState();
await persistState();
server.listen(PORT, "0.0.0.0", () => {
  console.log(JSON.stringify({ event: "bigfish.local_runtime.started", port: PORT, models: MODEL_IDS, concurrency: MAX_CONCURRENCY }));
});
