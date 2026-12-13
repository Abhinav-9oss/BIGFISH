import assert from "node:assert/strict";
import { test } from "node:test";
import { connectBrowser } from "./browser-provider.mjs";

function fakeBrowser() {
  return {
    newContext() {},
    isConnected: () => true,
    close: async () => {},
  };
}

test("local provider launches sandboxed Chromium by default", async () => {
  let options;
  const browser = fakeBrowser();
  const chromium = {
    launch: async (value) => { options = value; return browser; },
    connectOverCDP: async () => { throw new Error("unexpected CDP connection"); },
  };
  const result = await connectBrowser({ chromium, env: {} });
  assert.equal(result.provider, "local");
  assert.equal(result.browser, browser);
  assert.equal(options.headless, true);
  assert.equal(options.chromiumSandbox, true);
});

test("local provider only disables sandbox when the caller explicitly marks a test-only run", async () => {
  let options;
  const chromium = {
    launch: async (value) => { options = value; return fakeBrowser(); },
    connectOverCDP: async () => { throw new Error("unexpected CDP connection"); },
  };
  await connectBrowser({ chromium, env: { BROWSER_PROVIDER: "local" }, testOnlyNoSandbox: true });
  assert.equal(options.chromiumSandbox, false);
});

test("remote-cdp provider connects using the configured secure endpoint", async () => {
  const endpoint = "wss://brapi.remote-browser.dev/connect?apiKey=example-secret&region=auto";
  let receivedEndpoint;
  let receivedOptions;
  const browser = fakeBrowser();
  const chromium = {
    launch: async () => { throw new Error("unexpected local launch"); },
    connectOverCDP: async (url, options) => {
      receivedEndpoint = url;
      receivedOptions = options;
      return browser;
    },
  };
  const result = await connectBrowser({
    chromium,
    env: { BROWSER_PROVIDER: "remote-cdp", BROWSER_RUNTIME_CDP_URL: endpoint },
  });
  assert.equal(result.provider, "remote-cdp");
  assert.equal(result.browser, browser);
  assert.equal(receivedEndpoint, endpoint);
  assert.deepEqual(receivedOptions, { timeout: 15_000 });
});

test("remote-cdp provider rejects missing or insecure endpoints before connecting", async () => {
  let calls = 0;
  const chromium = {
    launch: async () => { throw new Error("unexpected local launch"); },
    connectOverCDP: async () => { calls += 1; return fakeBrowser(); },
  };
  await assert.rejects(
    connectBrowser({ chromium, env: { BROWSER_PROVIDER: "remote-cdp" } }),
    /BROWSER_RUNTIME_CDP_URL is required/,
  );
  for (const endpoint of [
    "https://example.com/cdp",
    "ws://example.com/cdp",
    "wss://user:pass@example.com/cdp",
    "wss://example.com/cdp#fragment",
    "not-a-url",
  ]) {
    await assert.rejects(
      connectBrowser({ chromium, env: { BROWSER_PROVIDER: "remote-cdp", BROWSER_RUNTIME_CDP_URL: endpoint } }),
      /BROWSER_RUNTIME_CDP_URL/,
    );
  }
  assert.equal(calls, 0);
});

test("unknown providers fail closed", async () => {
  const chromium = {
    launch: async () => { throw new Error("unexpected local launch"); },
    connectOverCDP: async () => { throw new Error("unexpected CDP connection"); },
  };
  await assert.rejects(
    connectBrowser({ chromium, env: { BROWSER_PROVIDER: "unknown" } }),
    /Unsupported BROWSER_PROVIDER/,
  );
});


test("remote-cdp provider redacts credential-bearing endpoint details from connection errors", async () => {
  const endpoint = "wss://brapi.remote-browser.dev/connect?apiKey=must-not-leak&region=auto";
  const chromium = {
    launch: async () => { throw new Error("unexpected local launch"); },
    connectOverCDP: async () => { throw new Error(`connection failed for ${endpoint}`); },
  };
  await assert.rejects(
    connectBrowser({
      chromium,
      env: { BROWSER_PROVIDER: "remote-cdp", BROWSER_RUNTIME_CDP_URL: endpoint },
    }),
    (error) => {
      assert.match(error.message, /Remote Chromium connection failed/);
      assert.equal(error.message.includes("must-not-leak"), false);
      assert.equal(error.message.includes("brapi.remote-browser.dev"), false);
      return true;
    },
  );
});

test("cloudflare-browser-run provider is wired through the provider selector", async () => {
  const accountId = "0123456789abcdef0123456789abcdef";
  const sessionId = "1909cef7-23e8-4394-bc31-27404bf4348f";
  const endpoint = `wss://api.cloudflare.com/client/v4/accounts/${accountId}/browser-rendering/devtools/browser/${sessionId}`;
  const browser = fakeBrowser();
  const chromium = {
    launch: async () => { throw new Error("unexpected local launch"); },
    connectOverCDP: async (url) => {
      assert.equal(url, endpoint);
      return browser;
    },
  };
  const fetchImpl = async (_url, options) => ({
    ok: true,
    status: options.method === "POST" ? 200 : 200,
    json: async () => options.method === "POST"
      ? { sessionId, webSocketDebuggerUrl: endpoint }
      : { status: "closing" },
  });
  const result = await connectBrowser({
    chromium,
    env: {
      BROWSER_PROVIDER: "cloudflare-browser-run",
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_API_TOKEN: "cloudflare-provider-test-token",
    },
    fetchImpl,
  });
  assert.equal(result.provider, "cloudflare-browser-run");
  await result.close();
  assert.equal(browser.isConnected(), true);
});
