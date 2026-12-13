import assert from "node:assert/strict";
import { test } from "node:test";
import { connectCloudflareBrowserRun } from "./cloudflare-browser-run.mjs";

const accountId = "0123456789abcdef0123456789abcdef";
const token = "cloudflare-test-token-value-never-log";
const sessionId = "1909cef7-23e8-4394-bc31-27404bf4348f";
const websocketUrl = `wss://api.cloudflare.com/client/v4/accounts/${accountId}/browser-run/devtools/browser/${sessionId}`;
const env = {
  CLOUDFLARE_ACCOUNT_ID: accountId,
  CLOUDFLARE_API_TOKEN: token,
  BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS: "600000",
  BROWSER_PROVIDER: "cloudflare-browser-run",
};

function response(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function fakeBrowser() {
  return {
    closed: false,
    newContext: async () => ({}),
    isConnected: () => true,
    close: async function () { this.closed = true; },
  };
}

test("creates a Cloudflare Browser Run session, connects over CDP, and terminates it", async () => {
  const calls = [];
  const browser = fakeBrowser();
  const chromium = {
    connectOverCDP: async (url, options) => {
      calls.push({ kind: "connect", url, options });
      return browser;
    },
  };
  const fetchImpl = async (url, options) => {
    calls.push({ kind: options.method, url, options });
    if (options.method === "POST") return response({ sessionId, webSocketDebuggerUrl: websocketUrl });
    return response({ status: "closing" });
  };

  const connected = await connectCloudflareBrowserRun({ chromium, env, fetchImpl });
  assert.equal(connected.provider, "cloudflare-browser-run");
  assert.equal(connected.sessionId, sessionId);
  assert.equal(connected.browser, browser);
  assert.equal(calls[0].url, `https://api.cloudflare.com/client/v4/accounts/${accountId}/browser-run/devtools/browser?keep_alive=600000`);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${token}`);
  assert.equal(calls[1].url, websocketUrl);
  assert.deepEqual(calls[1].options, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 20_000,
  });

  await connected.close();
  await connected.close();
  assert.equal(browser.closed, true);
  assert.equal(calls.filter((call) => call.kind === "DELETE").length, 1);
  assert.equal(calls[2].url, `https://api.cloudflare.com/client/v4/accounts/${accountId}/browser-run/devtools/browser/${sessionId}`);
});

test("accepts Cloudflare's enveloped API response", async () => {
  const chromium = { connectOverCDP: async () => fakeBrowser() };
  const fetchImpl = async () => response({
    success: true,
    result: { sessionId, webSocketDebuggerUrl: websocketUrl },
  });
  const connected = await connectCloudflareBrowserRun({ chromium, env, fetchImpl });
  assert.equal(connected.sessionId, sessionId);
  await connected.close();
});

test("rejects missing credentials and invalid keep-alive values before network access", async () => {
  let calls = 0;
  const chromium = { connectOverCDP: async () => fakeBrowser() };
  const fetchImpl = async () => { calls += 1; return response({}); };

  for (const invalidEnv of [
    { ...env, CLOUDFLARE_ACCOUNT_ID: "" },
    { ...env, CLOUDFLARE_API_TOKEN: "" },
    { ...env, BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS: "1200001" },
    { ...env, BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS: "not-a-number" },
  ]) {
    await assert.rejects(connectCloudflareBrowserRun({ chromium, env: invalidEnv, fetchImpl }));
  }
  assert.equal(calls, 0);
});

test("accepts the documented 20-minute keep-alive maximum", async () => {
  const maxEnv = { ...env, BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS: "1200000" };
  const chromium = { connectOverCDP: async () => fakeBrowser() };
  const fetchImpl = async (url, options) => {
    if (options.method === "POST") {
      assert.match(url, /keep_alive=1200000/);
      return response({ sessionId, webSocketDebuggerUrl: websocketUrl });
    }
    return response({ status: "closed" });
  };
  const connected = await connectCloudflareBrowserRun({ chromium, env: maxEnv, fetchImpl });
  await connected.close();
});

test("rejects unexpected provider WebSocket origins and paths", async () => {
  let connects = 0;
  const chromium = { connectOverCDP: async () => { connects += 1; return fakeBrowser(); } };
  const fetchImpl = async () => response({
    sessionId,
    webSocketDebuggerUrl: `wss://attacker.example/${sessionId}`,
  });
  await assert.rejects(
    connectCloudflareBrowserRun({ chromium, env, fetchImpl }),
    /unexpected WebSocket endpoint/,
  );
  assert.equal(connects, 0);
});

test("cleans up a provider session if the CDP connection fails without leaking credentials", async () => {
  const calls = [];
  const chromium = {
    connectOverCDP: async () => { throw new Error(`failed for Bearer ${token}`); },
  };
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method });
    return options.method === "POST"
      ? response({ sessionId, webSocketDebuggerUrl: websocketUrl })
      : response({ status: "closing" });
  };

  await assert.rejects(
    connectCloudflareBrowserRun({ chromium, env, fetchImpl }),
    (error) => {
      assert.match(error.message, /session connection failed/);
      assert.equal(error.message.includes(token), false);
      return true;
    },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "DELETE");
});

test("maps provider rate limiting to service unavailable without exposing response bodies", async () => {
  const chromium = { connectOverCDP: async () => fakeBrowser() };
  const fetchImpl = async () => ({
    ok: false,
    status: 429,
    json: async () => ({ error: token }),
  });
  await assert.rejects(
    connectCloudflareBrowserRun({ chromium, env, fetchImpl }),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.retryAfterMs, undefined);
      assert.equal(error.message.includes(token), false);
      return true;
    },
  );
});

test("treats a provider-side session already closed as a successful cleanup", async () => {
  const browser = fakeBrowser();
  const chromium = { connectOverCDP: async () => browser };
  let deleteCalls = 0;
  const fetchImpl = async (_url, options) => {
    if (options.method === "POST") return response({ sessionId, webSocketDebuggerUrl: websocketUrl });
    deleteCalls += 1;
    return response({ error: "not found" }, 404);
  };
  const connected = await connectCloudflareBrowserRun({ chromium, env, fetchImpl });
  await assert.doesNotReject(connected.close());
  assert.equal(deleteCalls, 1);
});

test("cleans up a created session when Cloudflare returns an unexpected endpoint", async () => {
  const calls = [];
  const chromium = { connectOverCDP: async () => { throw new Error("must not connect"); } };
  const fetchImpl = async (url, options) => {
    calls.push({ url, method: options.method });
    return options.method === "POST"
      ? response({ sessionId, webSocketDebuggerUrl: "wss://unexpected.example/browser" })
      : response({ status: "closing" });
  };
  await assert.rejects(
    connectCloudflareBrowserRun({ chromium, env, fetchImpl }),
    /unexpected WebSocket endpoint/,
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, "DELETE");
});

test("retries provider session deletion after a transient cleanup failure", async () => {
  const browser = fakeBrowser();
  const chromium = { connectOverCDP: async () => browser };
  let deleteCalls = 0;
  const fetchImpl = async (_url, options) => {
    if (options.method === "POST") return response({ sessionId, webSocketDebuggerUrl: websocketUrl });
    deleteCalls += 1;
    return deleteCalls === 1
      ? response({ error: "temporary provider error" }, 503)
      : response({ status: "closed" });
  };
  const connected = await connectCloudflareBrowserRun({ chromium, env, fetchImpl });
  await assert.rejects(connected.close(), /request was rejected/);
  await assert.doesNotReject(connected.close());
  assert.equal(deleteCalls, 2);
});

test("preserves Cloudflare Retry-After for bounded runtime recovery", async () => {
  const chromium = { connectOverCDP: async () => fakeBrowser() };
  const fetchImpl = async () => ({
    ok: false,
    status: 429,
    headers: { get: (name) => name.toLowerCase() === "retry-after" ? "20" : null },
  });
  await assert.rejects(
    connectCloudflareBrowserRun({ chromium, env, fetchImpl }),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.providerStatus, 429);
      assert.equal(error.retryAfterMs, 20_000);
      return true;
    },
  );
});
