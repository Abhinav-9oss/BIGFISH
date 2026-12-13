/**
 * Cloudflare Browser Run session provisioning adapter.
 *
 * API contract is based on Cloudflare's documented CDP session-management API:
 * POST /accounts/{account}/browser-run/devtools/browser?keep_alive=...
 * DELETE /accounts/{account}/browser-run/devtools/browser/{sessionId}
 *
 * Provider credentials are read only from the runtime environment and are
 * never included in errors, logs, returned objects, or source-controlled files.
 */
const API_ORIGIN = "https://api.cloudflare.com";
const API_PREFIX = "/client/v4/accounts";
const DEFAULT_KEEP_ALIVE_MS = 600_000;
const MIN_KEEP_ALIVE_MS = 10_000;
const MAX_KEEP_ALIVE_MS = 1_200_000;
const REQUEST_TIMEOUT_MS = 15_000;

function readConfiguration(env) {
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = (env.CLOUDFLARE_API_TOKEN || "").trim();
  const rawKeepAlive = env.BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS;
  const keepAliveMs = rawKeepAlive === undefined || rawKeepAlive === ""
    ? DEFAULT_KEEP_ALIVE_MS
    : Number(rawKeepAlive);

  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID must be a 32-character Cloudflare account ID.");
  }
  if (!apiToken || apiToken.length < 20) {
    throw new Error("CLOUDFLARE_API_TOKEN is required and must be a valid secret.");
  }
  if (!Number.isInteger(keepAliveMs) || keepAliveMs < MIN_KEEP_ALIVE_MS || keepAliveMs > MAX_KEEP_ALIVE_MS) {
    throw new Error("BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS must be between 10000 and 1200000.");
  }
  return { accountId, apiToken, keepAliveMs };
}

function sessionPath(accountId, sessionId) {
  return `${API_PREFIX}/${accountId}/browser-run/devtools/browser/${sessionId}`;
}

function validateSessionResponse(payload, accountId) {
  const data = payload?.result && typeof payload.result === "object" ? payload.result : payload;
  const sessionId = data?.sessionId;
  const websocketUrl = data?.webSocketDebuggerUrl;
  if (typeof sessionId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(sessionId)
      || typeof websocketUrl !== "string") {
    throw new Error("Cloudflare Browser Run returned an invalid session response.");
  }

  let parsed;
  try { parsed = new URL(websocketUrl); } catch {
    throw new Error("Cloudflare Browser Run returned an invalid WebSocket endpoint.");
  }
  const expectedPath = `${sessionPath(accountId, sessionId)}`;
  if (parsed.protocol !== "wss:" || parsed.hostname !== "api.cloudflare.com"
      || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash
      || parsed.pathname !== expectedPath) {
    throw new Error("Cloudflare Browser Run returned an unexpected WebSocket endpoint.");
  }
  return { sessionId, websocketUrl };
}

async function providerRequest(fetchImpl, url, options) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error("Cloudflare Browser Run request failed. Check provider availability and runtime network access.");
  }
  if (!response.ok) {
    // Do not surface response bodies: provider errors can contain account or session details.
    const rawRetryAfter = response.headers?.get?.("retry-after");
    const retryAfterSeconds = rawRetryAfter === null || rawRetryAfter === undefined
      ? Number.NaN
      : Number(rawRetryAfter);
    const retryAfterMs = response.status === 429 && Number.isFinite(retryAfterSeconds)
      && retryAfterSeconds >= 0
      ? Math.min(retryAfterSeconds * 1_000, 24 * 60 * 60 * 1_000)
      : undefined;
    throw Object.assign(new Error("Cloudflare Browser Run request was rejected."), {
      status: response.status === 429 ? 503 : 502,
      providerStatus: response.status,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
  return response;
}

export async function connectCloudflareBrowserRun({
  chromium,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  if (!chromium || typeof chromium.connectOverCDP !== "function") {
    throw new TypeError("A Playwright Chromium browser type is required.");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("A Fetch-compatible provider transport is required.");
  }

  const { accountId, apiToken, keepAliveMs } = readConfiguration(env);
  const basePath = `${API_PREFIX}/${accountId}/browser-run/devtools/browser`;
  const createUrl = `${API_ORIGIN}${basePath}?keep_alive=${keepAliveMs}`;
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    Accept: "application/json",
  };

  const createResponse = await providerRequest(fetchImpl, createUrl, {
    method: "POST",
    headers,
  });

  let payload;
  try { payload = await createResponse.json(); } catch {
    throw new Error("Cloudflare Browser Run returned invalid JSON while creating a session.");
  }
  if (payload?.success === false) {
    throw new Error("Cloudflare Browser Run could not create a browser session.");
  }

  const candidate = payload?.result && typeof payload.result === "object" ? payload.result : payload;
  const candidateSessionId = candidate?.sessionId;
  if (typeof candidateSessionId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(candidateSessionId)) {
    throw new Error("Cloudflare Browser Run returned an invalid session response.");
  }

  let session;
  try {
    session = validateSessionResponse(payload, accountId);
  } catch (error) {
    await providerRequest(fetchImpl, `${API_ORIGIN}${sessionPath(accountId, candidateSessionId)}`, {
      method: "DELETE",
      headers,
    }).catch(() => {});
    throw error;
  }
  const { sessionId, websocketUrl } = session;
  let browser;
  try {
    browser = await chromium.connectOverCDP(websocketUrl, {
      headers: { Authorization: `Bearer ${apiToken}` },
      timeout: 20_000,
    });
    if (!browser || typeof browser.newContext !== "function"
        || typeof browser.isConnected !== "function" || !browser.isConnected()) {
      throw new Error("Browser Run did not expose a connected Playwright browser.");
    }
  } catch {
    await providerRequest(fetchImpl, `${API_ORIGIN}${sessionPath(accountId, sessionId)}`, {
      method: "DELETE",
      headers,
    }).catch(() => {});
    throw new Error("Cloudflare Browser Run session connection failed. Check the API token permissions and provider availability.");
  }

  let closed = false;
  return {
    browser,
    provider: "cloudflare-browser-run",
    sessionId,
    close: async () => {
      if (closed) return;
      await browser.close().catch(() => {});
      try {
        await providerRequest(fetchImpl, `${API_ORIGIN}${sessionPath(accountId, sessionId)}`, {
          method: "DELETE",
          headers,
        });
      } catch (error) {
        if (error?.providerStatus !== 404) throw error;
      }
      closed = true;
    },
  };
}
