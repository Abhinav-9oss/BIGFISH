import http from "node:http";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { chromium } from "playwright";

const PORT = Number(process.env.PORT || 8790);
const TOKEN = process.env.BROWSER_RUNTIME_TOKEN || "";
function boundedInteger(value, fallback, min, max) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
}
const MAX_SESSIONS = boundedInteger(process.env.MAX_BROWSER_SESSIONS, 5, 1, 20);
const MAX_CONCURRENCY = boundedInteger(process.env.MAX_BROWSER_CONCURRENCY, 2, 1, 4);
const SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_STEPS = 20;
const STEP_TIMEOUT_MS = 12_000;
const MAX_TEXT_CHARS = 12_000;
const MAX_SCREENSHOT_BYTES = 1_500_000;
const sessions = new Map();
let browser;
let activeTasks = 0;

if (TOKEN.length < 32) {
  console.error("BROWSER_RUNTIME_TOKEN must contain at least 32 characters.");
  process.exit(1);
}

function send(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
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
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("BODY_TOO_LARGE"), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("INVALID_JSON"), { status: 400 });
  }
}

function isPublicAddress(address) {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

async function validatePublicUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("INVALID_URL"); }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("UNSUPPORTED_URL_SCHEME");
  if (url.username || url.password) throw new Error("URL_CREDENTIALS_NOT_ALLOWED");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new Error("PRIVATE_NETWORK_TARGET_BLOCKED");
  }
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw new Error("PRIVATE_NETWORK_TARGET_BLOCKED");
    return url;
  }
  let addresses;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error("HOSTNAME_RESOLUTION_FAILED");
  }
  if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
    throw new Error("PRIVATE_NETWORK_TARGET_BLOCKED");
  }
  return url;
}

function safeWorkspaceId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(value);
}

function safeSelector(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 1000;
}

async function createSession(workspaceId) {
  if (sessions.size >= MAX_SESSIONS) throw Object.assign(new Error("SESSION_CAPACITY_REACHED"), { status: 429 });
  const context = await browser.newContext({
    acceptDownloads: false,
    ignoreHTTPSErrors: false,
    serviceWorkers: "block",
    viewport: { width: 1365, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(STEP_TIMEOUT_MS);
  page.on("popup", (popup) => { void popup.close().catch(() => {}); });
  page.on("download", (download) => { void download.cancel().catch(() => {}); });
  await page.route("**/*", async (route) => {
    try {
      await validatePublicUrl(route.request().url());
      await route.continue();
    } catch {
      await route.abort("blockedbyclient").catch(() => {});
    }
  });
  const id = randomUUID();
  const session = { id, workspaceId, context, page, lastUsedAt: Date.now(), busy: false };
  sessions.set(id, session);
  return session;
}

async function closeSession(id, workspaceId) {
  const session = sessions.get(id);
  if (!session || session.workspaceId !== workspaceId || session.busy) return false;
  sessions.delete(id);
  await session.context.close().catch(() => {});
  return true;
}

async function runSteps(session, steps) {
  const results = [];
  for (const step of steps) {
    if (!step || typeof step !== "object" || Array.isArray(step) || typeof step.type !== "string") {
      throw Object.assign(new Error("INVALID_STEP"), { status: 400 });
    }
    let result = { type: step.type, ok: true };
    if (step.type === "navigate") {
      const url = await validatePublicUrl(step.url);
      await session.page.goto(url.href, { waitUntil: "domcontentloaded", timeout: STEP_TIMEOUT_MS });
      result.url = session.page.url();
      result.title = (await session.page.title()).slice(0, 300);
    } else if (step.type === "click") {
      if (!safeSelector(step.selector)) throw Object.assign(new Error("INVALID_SELECTOR"), { status: 400 });
      await session.page.locator(step.selector).first().click({ timeout: STEP_TIMEOUT_MS });
      result.url = session.page.url();
    } else if (step.type === "fill") {
      if (!safeSelector(step.selector) || typeof step.value !== "string" || step.value.length > 10_000) {
        throw Object.assign(new Error("INVALID_FILL_INPUT"), { status: 400 });
      }
      await session.page.locator(step.selector).first().fill(step.value, { timeout: STEP_TIMEOUT_MS });
    } else if (step.type === "extract_text") {
      const locator = step.selector === undefined ? session.page.locator("body") : session.page.locator(step.selector);
      if (step.selector !== undefined && !safeSelector(step.selector)) throw Object.assign(new Error("INVALID_SELECTOR"), { status: 400 });
      result.text = (await locator.first().innerText({ timeout: STEP_TIMEOUT_MS })).slice(0, MAX_TEXT_CHARS);
      result.truncated = result.text.length === MAX_TEXT_CHARS;
    } else if (step.type === "screenshot") {
      const image = await session.page.screenshot({ type: "jpeg", quality: 60, fullPage: false, timeout: STEP_TIMEOUT_MS });
      if (image.byteLength > MAX_SCREENSHOT_BYTES) throw Object.assign(new Error("SCREENSHOT_TOO_LARGE"), { status: 413 });
      result.mimeType = "image/jpeg";
      result.dataBase64 = image.toString("base64");
    } else {
      throw Object.assign(new Error("UNSUPPORTED_STEP_TYPE"), { status: 400 });
    }
    results.push(result);
  }
  return results;
}

const server = http.createServer(async (req, res) => {
  if (!authorized(req)) return send(res, 401, { error: "UNAUTHORIZED" });
  if (req.method === "GET" && req.url === "/health") {
    return send(res, browser?.isConnected() ? 200 : 503, {
      ready: Boolean(browser?.isConnected()),
      engine: "playwright-chromium",
      activeSessions: sessions.size,
      activeTasks,
      maxSessions: MAX_SESSIONS,
      maxConcurrency: MAX_CONCURRENCY,
      persistence: "process-memory",
    });
  }

  let body;
  try { body = await readJson(req); } catch (error) {
    return send(res, error.status || 400, { error: error.message || "INVALID_REQUEST" });
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || !safeWorkspaceId(body.workspaceId)) {
    return send(res, 400, { error: "INVALID_WORKSPACE_ID" });
  }

  if (req.method === "POST" && req.url === "/v1/browser/sessions") {
    try {
      const session = await createSession(body.workspaceId);
      return send(res, 201, { sessionId: session.id, workspaceId: session.workspaceId, expiresInSeconds: SESSION_TTL_MS / 1000 });
    } catch (error) {
      return send(res, error.status || 503, { error: error.message || "SESSION_CREATE_FAILED" });
    }
  }

  if (req.method === "DELETE" && req.url === "/v1/browser/sessions/close") {
    if (typeof body.sessionId !== "string") return send(res, 400, { error: "INVALID_SESSION_ID" });
    const closed = await closeSession(body.sessionId, body.workspaceId);
    return send(res, closed ? 200 : 404, { closed });
  }

  if (req.method === "POST" && req.url === "/v1/browser/tasks") {
    if (activeTasks >= MAX_CONCURRENCY) return send(res, 429, { error: "BROWSER_RUNTIME_BUSY" });
    if (typeof body.sessionId !== "string" || !Array.isArray(body.steps) || body.steps.length < 1 || body.steps.length > MAX_STEPS) {
      return send(res, 400, { error: "INVALID_BROWSER_TASK" });
    }
    const session = sessions.get(body.sessionId);
    if (!session || session.workspaceId !== body.workspaceId) return send(res, 404, { error: "SESSION_NOT_FOUND" });
    if (session.busy) return send(res, 409, { error: "SESSION_BUSY" });
    activeTasks += 1;
    session.busy = true;
    try {
      const results = await runSteps(session, body.steps);
      session.lastUsedAt = Date.now();
      return send(res, 200, {
        taskId: typeof body.taskId === "string" ? body.taskId.slice(0, 120) : null,
        sessionId: session.id,
        finalUrl: session.page.url(),
        title: (await session.page.title()).slice(0, 300),
        results,
        pageContentIsUntrusted: true,
      });
    } catch (error) {
      const status = error.status || 422;
      return send(res, status, { error: error.message || "BROWSER_TASK_FAILED", sessionId: session.id });
    } finally {
      session.busy = false;
      session.lastUsedAt = Date.now();
      activeTasks -= 1;
    }
  }

  return send(res, 404, { error: "NOT_FOUND" });
});

const cleanup = setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, session] of sessions) {
    if (!session.busy && session.lastUsedAt < cutoff) void closeSession(id, session.workspaceId);
  }
}, 60_000);
cleanup.unref();

async function start() {
  browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
  server.listen(PORT, "0.0.0.0", () => {
    console.log(JSON.stringify({ event: "bigfish.browser_runtime.started", port: PORT, engine: "playwright-chromium" }));
  });
}

async function shutdown() {
  clearInterval(cleanup);
  for (const session of sessions.values()) await session.context.close().catch(() => {});
  sessions.clear();
  if (browser) await browser.close().catch(() => {});
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
start().catch((error) => {
  console.error("Browser runtime failed to start:", error?.message || "unknown error");
  process.exit(1);
});
