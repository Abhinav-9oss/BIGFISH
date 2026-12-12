import http from "node:http";
import { createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, readdir, realpath, lstat, open } from "node:fs/promises";
import { dirname, join } from "node:path";

const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.LOCAL_RUNTIME_TOKEN || "";
const TERMINAL_TICKET_SECRET = process.env.TERMINAL_TICKET_SECRET || "";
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
const terminalWorkspaceRates = new Map();
const activeTerminalWorkspaceSockets = new Map();
let activeTerminalWebSockets = 0;
let state = { runtimeId: process.env.RUNTIME_ID || randomUUID(), runtimeVersion: "1.1.0", modelIds: MODEL_IDS,
  queuedTaskIds: [], status: "offline", capturedAt: Date.now(), terminalSessions: {}, terminalTicketNonces: {} };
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
          ? saved.terminalSessions : {},
        terminalTicketNonces: saved.terminalTicketNonces && typeof saved.terminalTicketNonces === "object" && !Array.isArray(saved.terminalTicketNonces)
          ? saved.terminalTicketNonces : {} };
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
    !["bash", "sh", "zsh", "unknown", "restricted"].includes(body.shell) ||
    (body.workspaceId !== undefined && !validWorkspaceId(body.workspaceId))) return null;
  const commandHistory=Array.isArray(body.commandHistory)?body.commandHistory.slice(-100):undefined;
  if(Array.isArray(body.commandHistory)&&(body.commandHistory.length>100||!commandHistory.every(entry=>entry&&typeof entry==="object"&&
    typeof entry.commandId==="string"&&/^[a-zA-Z0-9-]{8,80}$/.test(entry.commandId)&&typeof entry.command==="string"&&entry.command.length<=1000&&
    typeof entry.output==="string"&&entry.output.length<=MAX_TERMINAL_OUTPUT&&Number.isInteger(entry.exitCode)&&Number.isFinite(entry.completedAt)))) return null;
  return { sessionId, ...(typeof body.workspaceId==="string"?{workspaceId:body.workspaceId}:{}), workingDirectory:body.workingDirectory, shell:body.shell,
    ...(typeof body.lastCommandId==="string"?{lastCommandId:body.lastCommandId.slice(0,120)}:{}),
    ...(typeof body.lastExitCode==="number"||body.lastExitCode===null?{lastExitCode:body.lastExitCode}:{}),
    ...(typeof body.outputTail==="string"?{outputTail:body.outputTail.slice(-8000)}:{}), ...(commandHistory?{commandHistory}:{}),
    ...(Number.isFinite(body.createdAt)?{createdAt:body.createdAt}:{}), interrupted:body.interrupted===true };
}
function normalizeRuntimeSnapshot(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
    (body.runtimeId !== undefined && body.runtimeId !== state.runtimeId) ||
    !Array.isArray(body.queuedTaskIds) || body.queuedTaskIds.length > 100 ||
    !body.queuedTaskIds.every(x => typeof x === "string" && x.length <= 120)) return null;
  return { runtimeId: state.runtimeId, runtimeVersion: "1.1.0", modelIds: MODEL_IDS,
    queuedTaskIds: [...new Set(body.queuedTaskIds)], status: "offline", capturedAt: Date.now(),
    terminalSessions: state.terminalSessions, terminalTicketNonces: state.terminalTicketNonces };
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
  const terminalMatch = typeof req.url === "string" && req.url.match(/^\/v1\/terminal\/sessions\/([^/]+)\/checkpoint(?:\?.*)?$/);
  let terminalSessionId = "";
  try { terminalSessionId = terminalMatch ? decodeURIComponent(terminalMatch[1]) : ""; } catch {}
  if (terminalMatch && !validSessionId(terminalSessionId)) return send(res, 400, { error: "INVALID_SESSION_ID" });
  if (terminalMatch && (req.method === "GET" || req.method === "POST")) {
    try {
      const url=new URL(req.url,"http://runtime.internal");
      const body=req.method==="POST"?await readJson(req):null;
      const workspaceId=req.method==="GET"?url.searchParams.get("workspaceId"):body?.workspaceId;
      if(!validWorkspaceId(workspaceId)||(body&&body.workspaceId!==workspaceId)) return send(res,400,{error:"INVALID_WORKSPACE"});
      const key=terminalKey(workspaceId,terminalSessionId);
      if(req.method==="GET"){const session=state.terminalSessions[key];return session?send(res,200,{session}):send(res,404,{error:"SESSION_NOT_FOUND"});}
      const session=normalizeTerminalSnapshot(body,terminalSessionId);
      if(!session)return send(res,400,{error:"INVALID_TERMINAL_CHECKPOINT"});
      const existing=state.terminalSessions[key];
      const saved={...(existing||{}),...session,workspaceId,commandHistory:session.commandHistory??existing?.commandHistory??[],
        commandResults:existing?.commandResults??{},createdAt:existing?.createdAt??session.createdAt??Date.now()};
      state.terminalSessions[key]=saved;await persistState();return send(res,200,{saved:true,session:saved});
    }catch(error){return send(res,error?.message==="BODY_TOO_LARGE"?413:400,{error:"INVALID_TERMINAL_CHECKPOINT"});}
  }

  if (req.method === "GET" && req.url.startsWith("/v1/terminal/sessions?")) {
    const workspaceId = new URL(req.url, "http://runtime.internal").searchParams.get("workspaceId") || "";
    if (!validWorkspaceId(workspaceId)) return send(res, 400, { error: "INVALID_WORKSPACE" });
    const sessions = Object.values(state.terminalSessions)
      .filter(session => session && session.workspaceId === workspaceId)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 25)
      .map(session => ({ sessionId:session.sessionId,workspaceId,workingDirectory:session.workingDirectory||"/workspace",shell:session.shell||"restricted",
        outputTail:session.outputTail||"",lastCommandId:session.lastCommandId||null,lastExitCode:session.lastExitCode??null,
        commandHistory:Array.isArray(session.commandHistory)?session.commandHistory.slice(-100):[],
        interrupted:session.interrupted===true,createdAt:session.createdAt||0 }));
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


function consumeTerminalTicket(ticket, origin) {
  if (TERMINAL_TICKET_SECRET.length < 32 || typeof ticket !== "string" || ticket.length > 4096) return null;
  const parts = ticket.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const expected = createHmac("sha256", TERMINAL_TICKET_SECRET).update(parts[0]).digest();
    const supplied = Buffer.from(parts[1], "base64url");
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const now = Math.floor(Date.now() / 1000);
    if (payload?.v !== 1 || typeof payload.sub !== "string" || !payload.sub ||
      !validWorkspaceId(payload.workspaceId) || !validTerminalId(payload.sessionId) ||
      typeof payload.origin !== "string" || !payload.origin || payload.origin !== origin ||
      typeof payload.nonce !== "string" || !/^[a-f0-9]{32,64}$/.test(payload.nonce) ||
      !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) ||
      payload.exp <= now || payload.iat > now + 5 || payload.exp - payload.iat > 45 || payload.exp - now > 45) return null;
    const used = state.terminalTicketNonces || {};
    for (const [nonce, expiry] of Object.entries(used)) if (typeof expiry !== "number" || expiry <= now) delete used[nonce];
    if (Object.prototype.hasOwnProperty.call(used, payload.nonce) || Object.keys(used).length >= 5000) return null;
    used[payload.nonce] = payload.exp;
    state.terminalTicketNonces = used;
    return payload;
  } catch { return null; }
}

function sendWebSocketFrame(socket, opcode, value = "") {
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(String(value), "utf8");
  if (payload.length > 8192) return;
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  }
  if (!socket.destroyed) socket.write(Buffer.concat([header, payload]));
}

function closeWebSocket(socket, code = 1000, reason = "") {
  const text = Buffer.from(String(reason).slice(0, 100), "utf8");
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  sendWebSocketFrame(socket, 0x8, payload);
  socket.end();
}

function reserveTerminalSocket(workspaceId) {
  const workspaceCount = activeTerminalWorkspaceSockets.get(workspaceId) || 0;
  if (activeTerminalWebSockets >= 100 || workspaceCount >= 3) return null;
  activeTerminalWebSockets += 1;
  activeTerminalWorkspaceSockets.set(workspaceId, workspaceCount + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeTerminalWebSockets = Math.max(0, activeTerminalWebSockets - 1);
    const remaining = Math.max(0, (activeTerminalWorkspaceSockets.get(workspaceId) || 1) - 1);
    if (remaining === 0) activeTerminalWorkspaceSockets.delete(workspaceId);
    else activeTerminalWorkspaceSockets.set(workspaceId, remaining);
  };
}

function allowWorkspaceTerminalCommand(workspaceId, now = Date.now()) {
  let rate = terminalWorkspaceRates.get(workspaceId);
  if (!rate || now - rate.startedAt >= 60_000) {
    rate = { startedAt: now, count: 0 };
    terminalWorkspaceRates.set(workspaceId, rate);
  }
  if (rate.count >= 60) return false;
  rate.count += 1;
  return true;
}

function attachTerminalWebSocket(socket, ticket, releaseSocket) {
  const workspaceId = ticket.workspaceId;
  const sessionId = ticket.sessionId;
  const key = terminalKey(workspaceId, sessionId);
  let session = state.terminalSessions[key] || {
    sessionId, workspaceId, workingDirectory: "/workspace", shell: "restricted",
    commandHistory: [], commandResults: {}, interrupted: false, createdAt: Date.now(),
  };
  const wasInterrupted=session.interrupted===true;
  sendWebSocketFrame(socket,0x1,JSON.stringify({type:"ready",sessionId,outputTail:session.outputTail||"",
    commandHistory:Array.isArray(session.commandHistory)?session.commandHistory.slice(-100):[],
    lastCommandId:session.lastCommandId||null,lastExitCode:session.lastExitCode??null,interrupted:wasInterrupted}));
  if(wasInterrupted){session.interrupted=false;state.terminalSessions[key]=session;persistState().catch(()=>{});}
  let buffer = Buffer.alloc(0);
  let queued = Promise.resolve();
  let commandWindowStarted = Date.now();
  let commandCount = 0;
  let closed = false;

  const handleText = (text) => {
    queued = queued.then(async () => {
      let message;
      try { message = JSON.parse(text); } catch {
        sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "error", error: "INVALID_MESSAGE" }));
        return;
      }
      if (!message || typeof message !== "object" || message.type !== "command") {
        sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "error", error: "MESSAGE_TYPE_NOT_ALLOWED" }));
        return;
      }
      const commandId = typeof message.commandId === "string" ? message.commandId : "";
      const command = typeof message.command === "string" ? message.command : "";
      if (!/^[a-zA-Z0-9-]{8,80}$/.test(commandId) || !command.trim() || command.length > 1000) {
        sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "error", error: "INVALID_TERMINAL_REQUEST", commandId }));
        return;
      }
      const now = Date.now();
      if (now - commandWindowStarted >= 60_000) { commandWindowStarted = now; commandCount = 0; }
      commandCount += 1;
      if (commandCount > 20 || !allowWorkspaceTerminalCommand(workspaceId, now)) {
        sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "error", error: "TERMINAL_RATE_LIMIT", commandId }));
        return;
      }
      const prior = session.commandResults?.[commandId];
      if (prior) {
        sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "result", ...prior, duplicate: true }));
        return;
      }
      if (activeTerminalSessions.has(key)) {
        sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "error", error: "TERMINAL_SESSION_BUSY", commandId }));
        return;
      }
      activeTerminalSessions.add(key);
      try {
        const result = await executeSafeCommand(workspaceId, command);
        const record = { commandId, command: command.slice(0, 1000), output: result.output,
          exitCode: result.exitCode, completedAt: Date.now() };
        session.commandHistory = [...(Array.isArray(session.commandHistory) ? session.commandHistory : []), record].slice(-100);
        session.commandResults = { ...(session.commandResults || {}), [commandId]: record };
        const ids = Object.keys(session.commandResults);
        for (const oldId of ids.slice(0, Math.max(0, ids.length - 100))) delete session.commandResults[oldId];
        session.lastCommandId = commandId;
        session.lastExitCode = result.exitCode;
        session.outputTail = (String(session.outputTail || "") + "\n$ " + command + "\n" + result.output).slice(-MAX_TERMINAL_OUTPUT);
        session.interrupted = false;
        state.terminalSessions[key] = session;
        const workspaceKeys = Object.keys(state.terminalSessions)
          .filter(existingKey => existingKey.startsWith(workspaceId + ":"))
          .sort((a, b) => (state.terminalSessions[a].createdAt || 0) - (state.terminalSessions[b].createdAt || 0));
        for (const staleKey of workspaceKeys.slice(0, Math.max(0, workspaceKeys.length - 50))) delete state.terminalSessions[staleKey];
        await persistState();
        sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "result", ...record, duplicate: false, sessionId }));
      } catch (error) {
        sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "error",
          error: error instanceof Error ? error.message : "COMMAND_FAILED", commandId }));
      } finally {
        activeTerminalSessions.delete(key);
      }
    }).catch(() => sendWebSocketFrame(socket, 0x1, JSON.stringify({ type: "error", error: "TERMINAL_COMMAND_FAILED" })));
  };

  socket.on("data", chunk => {
    if (closed) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > 16 * 1024) return closeWebSocket(socket, 1009, "Frame buffer too large");
    while (buffer.length >= 2) {
      const first = buffer[0], second = buffer[1];
      const fin = (first & 0x80) !== 0, opcode = first & 0x0f, masked = (second & 0x80) !== 0;
      if ((first & 0x70) !== 0 || !fin || !masked) return closeWebSocket(socket, 1002, "Invalid frame");
      let length = second & 0x7f, offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2); offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        const bigLength = buffer.readBigUInt64BE(2);
        if (bigLength > 4096n) return closeWebSocket(socket, 1009, "Message too large");
        length = Number(bigLength); offset = 10;
      }
      if (length > 4096 || (opcode >= 0x8 && (!fin || length > 125))) return closeWebSocket(socket, 1009, "Message too large");
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      buffer = buffer.subarray(offset + 4 + length);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      if (opcode === 0x8) { closed = true; sendWebSocketFrame(socket, 0x8, payload.subarray(0, 125)); socket.end(); return; }
      if (opcode === 0x9) { sendWebSocketFrame(socket, 0xA, payload); continue; }
      if (opcode === 0xA) continue;
      if (opcode !== 0x1) return closeWebSocket(socket, 1003, "Text messages only");
      let text;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(payload); }
      catch { return closeWebSocket(socket, 1007, "Invalid UTF-8"); }
      handleText(text);
    }
  });
  const release = () => { if (!closed) closed = true; releaseSocket(); };
  socket.on("close", release);
  socket.on("end", release);
  socket.on("error", release);
  socket.setTimeout(5 * 60_000, () => closeWebSocket(socket, 1001, "Idle timeout"));
  socket.setNoDelay(true);
}

server.on("upgrade", async (req, socket) => {
  socket.on("error", () => {});
  const url = new URL(req.url || "/", "http://runtime.internal");
  if (url.pathname !== "/v1/terminal/ws") {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const origin = req.headers.origin || "";
  const key = req.headers["sec-websocket-key"];
  const validKey = typeof key === "string" && Buffer.from(key, "base64").length === 16;
  if (req.method !== "GET" || String(req.headers.upgrade || "").toLowerCase() !== "websocket" ||
    !String(req.headers.connection || "").toLowerCase().split(",").map(value => value.trim()).includes("upgrade") ||
    req.headers["sec-websocket-version"] !== "13" || !validKey) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const ticket = consumeTerminalTicket(req.headers["x-bigfish-terminal-ticket"], origin);
  if (!ticket) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const releaseSocket = reserveTerminalSocket(ticket.workspaceId);
  if (!releaseSocket) {
    socket.write("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  try { await persistState(); } catch {
    releaseSocket();
    socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const sessionKey=terminalKey(ticket.workspaceId,ticket.sessionId);
  if(!state.terminalSessions[sessionKey])state.terminalSessions[sessionKey]={sessionId:ticket.sessionId,workspaceId:ticket.workspaceId,
    workingDirectory:"/workspace",shell:"restricted",commandHistory:[],commandResults:{},outputTail:"",interrupted:false,createdAt:Date.now()};
  try{await persistState();}catch{releaseSocket();socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");socket.destroy();return;}
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
    accept + "\r\n\r\n");
  attachTerminalWebSocket(socket, ticket, releaseSocket);
});

await loadState();
await persistState();
server.listen(PORT, "0.0.0.0", () => {
  console.log(JSON.stringify({ event: "bigfish.local_runtime.started", port: PORT, models: MODEL_IDS, concurrency: MAX_CONCURRENCY }));
});
