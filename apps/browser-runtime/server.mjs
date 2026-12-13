import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { chromium } from "playwright";
import { connectBrowser } from "./browser-provider.mjs";
import { watchBrowserConnection } from "./browser-lifecycle.mjs";

const PORT = Number(process.env.PORT || 8790);
const TOKEN = process.env.BROWSER_RUNTIME_TOKEN || "";
const MAX_BODY_BYTES = 64 * 1024;
const configuredSessions = Number(process.env.BROWSER_MAX_SESSIONS || 2);
const configuredProvider = (process.env.BROWSER_PROVIDER || "local").trim().toLowerCase();
const providerSessionLimit = configuredProvider === "cloudflare-browser-run" ? 2 : 4;
const MAX_SESSIONS = Number.isFinite(configuredSessions)
  ? Math.max(1, Math.min(providerSessionLimit, Math.floor(configuredSessions)))
  : 2;
const configuredTtl = Number(process.env.BROWSER_SESSION_TTL_MS || 600_000);
const SESSION_TTL_MS = Number.isFinite(configuredTtl) ? Math.max(60_000, Math.min(15 * 60_000, configuredTtl)) : 600_000;
const NAVIGATION_TIMEOUT_MS = 15_000;
const MAX_TEXT_CHARS = 16_000;
const MAX_SNAPSHOT_BYTES = 64_000;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const PAGE_INSPECTION_TIMEOUT_MS = 5_000;
const configuredLifetime = Number(process.env.BROWSER_SESSION_MAX_LIFETIME_MS || 900_000);
const SESSION_MAX_LIFETIME_MS = Number.isFinite(configuredLifetime) ? Math.max(1_000, Math.min(900_000, configuredLifetime)) : 900_000;
const sessions = new Map();
let reservedSessions = 0;
let browser;
let browserProvider = "local";
let browserConnection;
let closeBrowserProvider;
let reconnecting = false;
let shuttingDown = false;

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
  const header = req.headers.authorization || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7) : "";
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(TOKEN);
  return suppliedBuffer.length === expectedBuffer.length && timingSafeEqual(suppliedBuffer, expectedBuffer);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("BODY_TOO_LARGE"), { status: 413 });
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw Object.assign(new Error("INVALID_JSON"), { status: 400 });
  }
}

function privateIpv4(address) {
  const p = address.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168))
    || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113)
    || (a === 100 && b >= 64 && b <= 127);
}

function privateIpv6(address) {
  const value = address.toLowerCase().split("%")[0];
  const dottedMapped = value.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dottedMapped) return privateIpv4(dottedMapped[1]);
  const hexMapped = value.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const high = Number.parseInt(hexMapped[1], 16);
    const low = Number.parseInt(hexMapped[2], 16);
    return privateIpv4([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd")
      || value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea")
      || value.startsWith("feb") || value.startsWith("ff") || value.startsWith("2002:")
      || value.startsWith("3fff:") || value.startsWith("2001:db8:")) return true;
  if (value.startsWith("2001:")) {
    const secondHextet = Number.parseInt(value.split(":")[1] || "0", 16);
    if (Number.isFinite(secondHextet) && secondHextet <= 0x01ff) return true;
  }
  return !(value.startsWith("2") || value.startsWith("3"));
}

function isPrivateAddress(address) {
  const version = isIP(address);
  return version === 4 ? privateIpv4(address) : version === 6 ? privateIpv6(address) : true;
}

async function assertPublicHttpUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw Object.assign(new Error("INVALID_URL"), { status: 400 }); }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw Object.assign(new Error("UNSUPPORTED_URL_SCHEME"), { status: 400 });
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const testLocalTarget = process.env.NODE_ENV === "test"
    && process.env.BROWSER_RUNTIME_TEST_ALLOW_LOCALHOST === "1"
    && host === "127.0.0.1";
  const allowedPort = url.protocol === "https:" ? "443" : "80";
  if (url.username || url.password || (url.port && url.port !== allowedPort && !testLocalTarget)) {
    throw Object.assign(new Error("URL_CREDENTIALS_OR_PORT_NOT_ALLOWED"), { status: 400 });
  }
  if (testLocalTarget) return url;
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
      || host.endsWith(".internal") || host === "metadata.google.internal") {
    throw Object.assign(new Error("PRIVATE_NETWORK_TARGET_BLOCKED"), { status: 403 });
  }
  const literalVersion = isIP(host);
  if (literalVersion) {
    if (isPrivateAddress(host)) throw Object.assign(new Error("PRIVATE_NETWORK_TARGET_BLOCKED"), { status: 403 });
    return url;
  }
  let addresses;
  try { addresses = await lookup(host, { all: true, verbatim: true }); }
  catch { throw Object.assign(new Error("HOST_RESOLUTION_FAILED"), { status: 400 }); }
  if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw Object.assign(new Error("PRIVATE_NETWORK_TARGET_BLOCKED"), { status: 403 });
  }
  return url;
}

async function installRequestGuard(context) {
  await context.route("**/*", async (route) => {
    try {
      await assertPublicHttpUrl(route.request().url());
      await route.continue();
    } catch {
      await route.abort("blockedbyclient");
    }
  });
  await context.routeWebSocket("**/*", async (route) => {
    try {
      const target = new URL(route.url());
      if (target.protocol !== "ws:" && target.protocol !== "wss:") throw new Error("UNSUPPORTED_WEBSOCKET_SCHEME");
      target.protocol = target.protocol === "wss:" ? "https:" : "http:";
      await assertPublicHttpUrl(target.href);
      await route.connectToServer();
    } catch {
      route.close({ code: 1008, reason: "WebSocket target blocked by browser network policy" });
    }
  });
  context.on("page", (page) => {
    page.on("download", (download) => { void download.cancel().catch(() => {}); });
  });
}

function acquireSession(id) {
  const session = sessions.get(id);
  if (!session) throw Object.assign(new Error("SESSION_NOT_FOUND"), { status: 404 });
  const now = Date.now();
  if (session.expiresAt <= now || session.hardExpiresAt <= now) {
    void closeSession(id);
    throw Object.assign(new Error("SESSION_EXPIRED"), { status: 410 });
  }
  if (session.busy) throw Object.assign(new Error("SESSION_BUSY"), { status: 409 });
  session.busy = true;
  session.expiresAt = Math.min(now + SESSION_TTL_MS, session.hardExpiresAt);
  return session;
}

function releaseSession(session) {
  if (sessions.get(session.id) === session) session.busy = false;
}

async function createSession() {
  if (!browserConnection?.isConnected()) {
    throw Object.assign(new Error("BROWSER_RUNTIME_UNAVAILABLE"), { status: 503 });
  }
  if (sessions.size + reservedSessions >= MAX_SESSIONS) {
    throw Object.assign(new Error("SESSION_CAPACITY_REACHED"), { status: 429 });
  }
  reservedSessions += 1;
  let context;
  try {
    context = await browser.newContext({
      acceptDownloads: false,
      javaScriptEnabled: true,
      serviceWorkers: "block",
      viewport: { width: 1280, height: 800 },
    });
    await installRequestGuard(context);
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    context.on("page", (popup) => { if (popup !== page) void popup.close().catch(() => {}); });
    const now = Date.now();
    const id = randomUUID();
    const hardExpiresAt = now + SESSION_MAX_LIFETIME_MS;
    sessions.set(id, {
      id, context, page, createdAt: now, busy: false,
      expiresAt: Math.min(now + SESSION_TTL_MS, hardExpiresAt),
      hardExpiresAt,
    });
    return { sessionId: id, expiresInMs: Math.min(SESSION_TTL_MS, SESSION_MAX_LIFETIME_MS), maxLifetimeMs: SESSION_MAX_LIFETIME_MS };
  } catch (error) {
    await context?.close().catch(() => {});
    throw error;
  } finally {
    reservedSessions -= 1;
  }
}

async function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return false;
  sessions.delete(id);
  await session.context.close().catch(() => {});
  return true;
}

async function inspectPage(page, sessionId) {
  let timeoutId;
  const evaluation = page.evaluate((maxText) => {
    const visible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden"
        && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const text = (element) => (element.innerText ?? "").trim().replace(/\s+/g, " ");
    const links = Array.from(document.querySelectorAll("a[href]")).filter(visible).slice(0, 25).map((a) => ({
      text: text(a).slice(0, 150),
      href: a.href.slice(0, 512),
      ariaLabel: (a.getAttribute("aria-label") || "").slice(0, 120),
    }));
    const buttons = Array.from(document.querySelectorAll("button,[role=button],input[type=button],input[type=submit]"))
      .filter(visible).slice(0, 20).map((button) => ({
        text: text(button).slice(0, 200),
        ariaLabel: (button.getAttribute("aria-label") || "").slice(0, 120),
        disabled: Boolean(button.disabled),
        type: (button.getAttribute("type") || "").slice(0, 30),
      }));
    const inputs = Array.from(document.querySelectorAll("input,textarea,select")).filter(visible).slice(0, 20).map((input) => ({
      tag: input.tagName.toLowerCase().slice(0, 20),
      type: (input.getAttribute("type") || "").slice(0, 30),
      name: (input.getAttribute("name") || "").slice(0, 100),
      placeholder: (input.getAttribute("placeholder") || "").slice(0, 150),
      ariaLabel: (input.getAttribute("aria-label") || "").slice(0, 120),
      disabled: Boolean(input.disabled),
      // Values are deliberately never collected.
    }));
    const headings = Array.from(document.querySelectorAll("h1,h2,h3")).filter(visible).slice(0, 30).map((h) => ({
      level: Number(h.tagName.slice(1)),
      text: text(h).slice(0, 200),
    }));
    const bodyText = document.body ? text(document.body).slice(0, maxText) : "";
    return {
      title: document.title.slice(0, 300),
      url: location.href.slice(0, 2048),
      headings,
      text: bodyText,
      links,
      buttons,
      inputs,
    };
  }, MAX_TEXT_CHARS);

  try {
    const snapshot = await Promise.race([
      evaluation,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(Object.assign(new Error("PAGE_INSPECTION_TIMEOUT"), { code: "PAGE_INSPECTION_TIMEOUT" }));
        }, PAGE_INSPECTION_TIMEOUT_MS);
      }),
    ]);
    if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_SNAPSHOT_BYTES) {
      throw Object.assign(new Error("PAGE_SNAPSHOT_TOO_LARGE"), { status: 413 });
    }
    return snapshot;
  } catch (error) {
    if (error?.code === "PAGE_INSPECTION_TIMEOUT") {
      void closeSession(sessionId);
      throw Object.assign(new Error("PAGE_INSPECTION_TIMEOUT"), { status: 504 });
    }
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}


async function evaluateWithDeadline(page, sessionId, callback, argument) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("BROWSER_PAGE_EVALUATION_TIMEOUT"), { status: 504 })), 5_000);
  });
  try {
    return await Promise.race([page.evaluate(callback, argument), timeout]);
  } catch (error) {
    if (error?.message === "BROWSER_PAGE_EVALUATION_TIMEOUT") void closeSession(sessionId);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function getVisibleLinkHref(page, sessionId, index) {
  return evaluateWithDeadline(page, sessionId, (targetIndex) => {
    const visible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden"
        && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const links = Array.from(document.querySelectorAll("a[href]")).filter(visible).slice(0, 25);
    const link = links[targetIndex];
    if (!link || link.hasAttribute("download") || link.getAttribute("aria-disabled") === "true") return null;
    return link.href;
  }, index);
}

async function getGetSearchTarget(page, sessionId) {
  return evaluateWithDeadline(page, sessionId, () => {
    const visible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden"
        && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
    };
    const candidates = Array.from(document.querySelectorAll(
      'input[type="search"],input[type="text"][name="q"],input[type="text"][name="query"],[role="searchbox"]',
    )).filter(visible);
    const input = candidates.find((candidate) => {
      const name = candidate.getAttribute("name");
      return !candidate.disabled && !!candidate.form
        && candidate.form.method.toLowerCase() === "get" && !!name && name.length <= 80;
    });
    if (!input || !input.form) return null;
    const name = input.getAttribute("name");
    if (!name) return null;
    return { action: input.form.action || location.href, name };
  });
}

async function handle(req, res) {
  if (!authorized(req)) return send(res, 401, { error: "UNAUTHORIZED" });
  const url = new URL(req.url || "/", "http://runtime.local");
  if (req.method === "GET" && url.pathname === "/health") {
    return send(res, browserConnection?.isConnected() ? 200 : 503, { ready: Boolean(browserConnection?.isConnected()), provider: browserProvider, sessions: sessions.size, maxSessions: MAX_SESSIONS });
  }
  try {
    if (req.method === "POST" && url.pathname === "/v1/sessions") {
      const result = await createSession();
      return send(res, 201, result);
    }
    if (req.method === "POST" && url.pathname === "/v1/navigate") {
      const body = await readJson(req);
      if (typeof body.sessionId !== "string" || typeof body.url !== "string") {
        return send(res, 400, { error: "SESSION_AND_URL_REQUIRED" });
      }
      const target = await assertPublicHttpUrl(body.url);
      const session = acquireSession(body.sessionId);
      try {
        const response = await session.page.goto(target.href, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
        if (!response && !session.page.url().startsWith("http")) throw Object.assign(new Error("NAVIGATION_BLOCKED"), { status: 403 });
        return send(res, 200, { status: response?.status() ?? 200, snapshot: await inspectPage(session.page, session.id) });
      } finally { releaseSession(session); }
    }
    if (req.method === "POST" && url.pathname === "/v1/follow-link") {
      const body = await readJson(req);
      if (typeof body.sessionId !== "string" || !Number.isInteger(body.index) || body.index < 0 || body.index >= 25) {
        return send(res, 400, { error: "SESSION_AND_LINK_INDEX_REQUIRED" });
      }
      const session = acquireSession(body.sessionId);
      try {
        const href = await getVisibleLinkHref(session.page, session.id, body.index);
        if (!href) return send(res, 404, { error: "BROWSER_LINK_NOT_FOUND" });
        const target = await assertPublicHttpUrl(href);
        const response = await session.page.goto(target.href, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
        return send(res, 200, {
          status: response?.status() ?? 200,
          snapshot: await inspectPage(session.page, session.id),
        });
      } finally { releaseSession(session); }
    }
    if (req.method === "POST" && url.pathname === "/v1/search") {
      const body = await readJson(req);
      const query = typeof body.query === "string" ? body.query.trim() : "";
      if (typeof body.sessionId !== "string" || !query || query.length > 300) {
        return send(res, 400, { error: "SESSION_AND_SEARCH_QUERY_REQUIRED" });
      }
      const session = acquireSession(body.sessionId);
      try {
        const searchTarget = await getGetSearchTarget(session.page, session.id);
        if (!searchTarget) return send(res, 422, { error: "SAFE_GET_SEARCH_FORM_NOT_FOUND" });
        const target = await assertPublicHttpUrl(searchTarget.action);
        target.searchParams.set(searchTarget.name, query);
        const response = await session.page.goto(target.href, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
        return send(res, 200, {
          status: response?.status() ?? 200,
          snapshot: await inspectPage(session.page, session.id),
        });
      } finally { releaseSession(session); }
    }
    if (req.method === "POST" && url.pathname === "/v1/input") {
      const body = await readJson(req);
      if (typeof body.sessionId !== "string" || typeof body.kind !== "string") {
        return send(res, 400, { error: "SESSION_AND_INPUT_KIND_REQUIRED" });
      }
      const session = acquireSession(body.sessionId);
      try {
        if (body.kind === "click") {
          if (typeof body.x !== "number" || !Number.isFinite(body.x) || body.x < 0 || body.x > 1279
              || typeof body.y !== "number" || !Number.isFinite(body.y) || body.y < 0 || body.y > 799) {
            return send(res, 400, { error: "INVALID_BROWSER_CLICK_COORDINATES" });
          }
          await session.page.mouse.click(Math.round(body.x), Math.round(body.y));
        } else if (body.kind === "text") {
          if (typeof body.text !== "string" || !body.text.length || body.text.length > 2000) {
            return send(res, 400, { error: "INVALID_BROWSER_TEXT_INPUT" });
          }
          await session.page.keyboard.insertText(body.text);
        } else if (body.kind === "key") {
          const allowedKeys = new Set([
            "Enter", "Tab", "Shift+Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown",
            "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space",
            "Control+A", "Control+Z", "Control+Y",
            "Control+ArrowLeft", "Control+ArrowRight", "Control+Backspace",
          ]);
          if (typeof body.key !== "string" || !allowedKeys.has(body.key)) {
            return send(res, 400, { error: "UNSUPPORTED_BROWSER_KEY" });
          }
          await session.page.keyboard.press(body.key);
        } else if (body.kind === "scroll") {
          if (typeof body.deltaX !== "number" || !Number.isFinite(body.deltaX) || Math.abs(body.deltaX) > 1200
              || typeof body.deltaY !== "number" || !Number.isFinite(body.deltaY) || Math.abs(body.deltaY) > 1200) {
            return send(res, 400, { error: "INVALID_BROWSER_SCROLL" });
          }
          await session.page.mouse.wheel(body.deltaX, body.deltaY);
        } else {
          return send(res, 400, { error: "UNSUPPORTED_BROWSER_INPUT" });
        }
        return send(res, 200, { snapshot: await inspectPage(session.page, session.id) });
      } finally { releaseSession(session); }
    }
    if (req.method === "POST" && url.pathname === "/v1/inspect") {
      const body = await readJson(req);
      if (typeof body.sessionId !== "string") return send(res, 400, { error: "SESSION_ID_REQUIRED" });
      const session = acquireSession(body.sessionId);
      try { return send(res, 200, { snapshot: await inspectPage(session.page, session.id) }); }
      finally { releaseSession(session); }
    }
    if (req.method === "POST" && url.pathname === "/v1/screenshot") {
      const body = await readJson(req);
      if (typeof body.sessionId !== "string") return send(res, 400, { error: "SESSION_ID_REQUIRED" });
      const session = acquireSession(body.sessionId);
      try {
        const image = await session.page.screenshot({ type: "png", fullPage: false, animations: "disabled", timeout: 5000 });
        if (image.byteLength > MAX_SCREENSHOT_BYTES) {
          return send(res, 413, { error: "BROWSER_SCREENSHOT_TOO_LARGE" });
        }
        res.writeHead(200, {
          "content-type": "image/png",
          "content-length": image.length,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        return res.end(image);
      } finally { releaseSession(session); }
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/v1/sessions/")) {
      const id = decodeURIComponent(url.pathname.slice("/v1/sessions/".length));
      if (!id || id.includes("/")) return send(res, 400, { error: "INVALID_SESSION_ID" });
      const closed = await closeSession(id);
      return send(res, closed ? 200 : 404, { closed });
    }
    return send(res, 404, { error: "NOT_FOUND" });
  } catch (error) {
    const status = Number(error?.status) || (error?.name === "TimeoutError" ? 504 : 502);
    return send(res, status, { error: error?.message || "BROWSER_RUNTIME_FAILED" });
  }
}

const server = http.createServer((req, res) => { void handle(req, res); });
const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) if (session.expiresAt <= now) void closeSession(id);
}, 30_000);
cleanup.unref();

const reconnectDelays = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 60_000];

async function connectRuntimeBrowser() {
  const testOnlyNoSandbox = process.env.NODE_ENV === "test" && process.env.BROWSER_RUNTIME_TEST_ALLOW_NO_SANDBOX === "1";
  const connected = await connectBrowser({ chromium, env: process.env, testOnlyNoSandbox });
  if (shuttingDown) {
    await (connected.close?.() || connected.browser.close()).catch(() => {});
    throw new Error("BROWSER_RUNTIME_SHUTTING_DOWN");
  }
  browser = connected.browser;
  browserProvider = connected.provider;
  const connectedBrowser = connected.browser;
  closeBrowserProvider = connected.close || (() => connectedBrowser.close());
  browserConnection = watchBrowserConnection(browser, async () => {
    console.error("BROWSER_RUNTIME_BROWSER_DISCONNECTED");
    const oldClose = closeBrowserProvider;
    browserConnection?.dispose();
    browserConnection = null;
    browser = null;
    closeBrowserProvider = null;
    await Promise.all([...sessions.keys()].map((id) => closeSession(id)));
    await oldClose?.().catch(() => {});
    void reconnectRuntimeBrowserWithBackoff();
  });
  if (!browserConnection.isConnected()) {
    const failedClose = closeBrowserProvider;
    browserConnection.dispose();
    browserConnection = null;
    browser = null;
    closeBrowserProvider = null;
    await failedClose?.().catch(() => {});
    throw new Error("BROWSER_RUNTIME_BROWSER_DISCONNECTED_DURING_CONNECT");
  }
}

async function reconnectRuntimeBrowserWithBackoff() {
  if (reconnecting || shuttingDown) return;
  reconnecting = true;
  let attempt = 0;
  let nextDelay = reconnectDelays[0];
  try {
    while (!shuttingDown) {
      await new Promise((resolve) => setTimeout(resolve, nextDelay));
      if (shuttingDown) return;
      try {
        await connectRuntimeBrowser();
        console.log(JSON.stringify({
          event: "bigfish.browser_runtime.reconnected",
          provider: browserProvider,
          attempt: attempt + 1,
        }));
        return;
      } catch (error) {
        attempt = Math.min(attempt + 1, reconnectDelays.length - 1);
        const exponentialDelay = reconnectDelays[attempt];
        const providerDelay = Number(error?.retryAfterMs);
        nextDelay = Number.isFinite(providerDelay) && providerDelay >= 0
          ? Math.max(exponentialDelay, providerDelay)
          : exponentialDelay;
        console.error("BROWSER_RUNTIME_PROVIDER_RECONNECT_FAILED", attempt);
      }
    }
  } finally {
    reconnecting = false;
  }
}

async function start() {
  try {
    await connectRuntimeBrowser();
  } catch {
    // Keep the HTTP service available but unready while provider recovery runs.
    // This lets health checks report 503 and avoids a tight container restart loop.
    console.error("BROWSER_RUNTIME_INITIAL_PROVIDER_CONNECTION_FAILED");
    void reconnectRuntimeBrowserWithBackoff();
  }
  server.listen(PORT, "0.0.0.0", () => {
    console.log(JSON.stringify({
      event: "bigfish.browser_runtime.started",
      port: PORT,
      provider: browserProvider,
      maxSessions: MAX_SESSIONS,
      ready: Boolean(browserConnection?.isConnected()),
    }));
  });
}
start().catch((error) => {
  console.error("BROWSER_RUNTIME_START_FAILED", error?.stack || error?.message || "unknown");
  process.exit(1);
});

async function shutdown() {
  shuttingDown = true;
  clearInterval(cleanup);
  for (const id of [...sessions.keys()]) await closeSession(id);
  await new Promise((resolve) => server.close(() => resolve()));
  browserConnection?.dispose();
  await closeBrowserProvider?.().catch(() => {});
}
process.on("SIGTERM", () => { void shutdown().finally(() => process.exit(0)); });
process.on("SIGINT", () => { void shutdown().finally(() => process.exit(0)); });
