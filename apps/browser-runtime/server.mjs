import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { chromium } from "playwright";

const PORT = Number(process.env.PORT || 8790);
const TOKEN = process.env.BROWSER_RUNTIME_TOKEN || "";
const MAX_BODY_BYTES = 64 * 1024;
const configuredSessions = Number(process.env.BROWSER_MAX_SESSIONS || 2);
const MAX_SESSIONS = Number.isFinite(configuredSessions) ? Math.max(1, Math.min(4, Math.floor(configuredSessions))) : 2;
const SESSION_TTL_MS = Math.max(60_000, Math.min(15 * 60_000, Number(process.env.BROWSER_SESSION_TTL_MS || 600_000)));
const NAVIGATION_TIMEOUT_MS = 15_000;
const MAX_TEXT_CHARS = 16_000;
const MAX_SNAPSHOT_BYTES = 64_000;
const PAGE_INSPECTION_TIMEOUT_MS = 5_000;
const configuredLifetime = Number(process.env.BROWSER_SESSION_MAX_LIFETIME_MS || 900_000);
const SESSION_MAX_LIFETIME_MS = Number.isFinite(configuredLifetime) ? Math.max(1_000, Math.min(900_000, configuredLifetime)) : 900_000;
const sessions = new Map();
let browser;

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
function privateIpv4(address) {
  const p = address.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 0 || b === 2 || b === 168))
    || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113)
    || (a === 100 && b >= 64 && b <= 127);
}

function privateIpv6(address) {
  const value = address.toLowerCase().split("%")[0];
  const dottedMapped = value.match(/^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/);
  if (dottedMapped) return privateIpv4(dottedMapped[1]);
  const hexMapped = value.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const high = Number.parseInt(hexMapped[1], 16);
    const low = Number.parseInt(hexMapped[2], 16);
    return privateIpv4([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd")
      || value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea")
      || value.startsWith("feb") || value.startsWith("ff")) return true;
  return !(value.startsWith("2") || value.startsWith("3")) || value.startsWith("2001:db8:");
}
function getSession(id) {
  const session = sessions.get(id);
  if (!session) throw Object.assign(new Error("SESSION_NOT_FOUND"), { status: 404 });
  const now = Date.now();
  if (session.expiresAt <= now || session.hardExpiresAt <= now) {
    void closeSession(id);
    throw Object.assign(new Error("SESSION_EXPIRED"), { status: 410 });
  }
  session.expiresAt = Math.min(now + SESSION_TTL_MS, session.hardExpiresAt);
  return session;
}

async function createSession() {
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
    sessions.set(id, { id, context, page, createdAt: now, expiresAt: Math.min(now + SESSION_TTL_MS, hardExpiresAt), hardExpiresAt });
    return { sessionId: id, expiresInMs: Math.min(SESSION_TTL_MS, SESSION_MAX_LIFETIME_MS) };
  } catch (error) {
    await context?.close().catch(() => {});
    throw error;
  } finally {
    reservedSessions -= 1;
  }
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
    const text = (element) => (element.innerText ?? "").trim().replace(/\\s+/g, " ");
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
    return { title: document.title.slice(0, 300), url: location.href.slice(0, 2048), headings, text: bodyText, links, buttons, inputs };
  }, MAX_TEXT_CHARS);

  try {
    const snapshot = await Promise.race([
      evaluation,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(Object.assign(new Error("PAGE_INSPECTION_TIMEOUT"), { code: "PAGE_INSPECTION_TIMEOUT" })), PAGE_INSPECTION_TIMEOUT_MS);
      }),
    ]);
    if (JSON.stringify(snapshot).length > MAX_SNAPSHOT_BYTES) {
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

