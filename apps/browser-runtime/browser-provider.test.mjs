import assert from "node:assert/strict";
import { test } from "node:test";
import { closeBrowser, connectBrowser, getBrowserProviderConfig } from "./browser-provider.mjs";

test("production local browser refuses startup without host egress isolation confirmation", async () => {
  assert.throws(() => getBrowserProviderConfig({ NODE_ENV: "production" }), /EGRESS_ISOLATION_GUARD/);
  await assert.rejects(connectBrowser({ launch: async () => { throw new Error("must not launch"); } }, {
    NODE_ENV: "production",
  }), /EGRESS_ISOLATION_GUARD/);
});

test("local browser provider requires explicit egress confirmation and preserves sandboxing", async () => {
  const env = {
    NODE_ENV: "production",
    BROWSER_RUNTIME_EGRESS_ISOLATION_CONFIRMED: "true",
    BROWSER_EGRESS_PROXY_URL: "http://browser-egress-proxy:3128",
  };
  const config = getBrowserProviderConfig(env);
  assert.equal(config.provider, "local");
  assert.equal(config.remote, false);
  assert.equal(config.maxSessionLifetimeMs, 900_000);
  assert.equal(config.egressProxyUrl, "http://browser-egress-proxy:3128");
  let launchOptions;
  const browser = { local: true, close: async () => {}, on: () => {} };
  const connected = await connectBrowser({
    launch: async (options) => { launchOptions = options; return browser; },
  }, env);
  assert.equal(connected, browser);
  assert.equal(launchOptions.chromiumSandbox, true);
  assert.equal(launchOptions.proxy.server, "http://browser-egress-proxy:3128");
  assert.equal(launchOptions.proxy.bypass, "<-loopback>");
  assert.ok(launchOptions.args.includes("--disable-quic"));
  assert.ok(launchOptions.args.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
  await closeBrowser(connected);
});

test("production remote providers refuse startup without verified host egress isolation", () => {
  assert.throws(() => getBrowserProviderConfig({
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_CDP_ENDPOINT: "wss://browser.example.test/devtools/browser",
    BROWSER_CDP_TOKEN: "a-secure-test-token-with-sufficient-length",
  }), /REMOTE_EGRESS_ISOLATION_GUARD/);
});

test("generic remote CDP requires WSS and authenticated production configuration", () => {
  assert.throws(() => getBrowserProviderConfig({
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    BROWSER_CDP_ENDPOINT: "ws://127.0.0.1:9222/devtools/browser",
    BROWSER_CDP_TOKEN: "a-secure-test-token-with-sufficient-length",
  }), /secure WSS/);

  const config = getBrowserProviderConfig({
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    BROWSER_CDP_ENDPOINT: "wss://browser.example.test/devtools/browser",
    BROWSER_CDP_TOKEN: "a-secure-test-token-with-sufficient-length",
  });
  assert.equal(config.remote, true);
  assert.equal(config.headers.Authorization, "Bearer a-secure-test-token-with-sufficient-length");
});

test("Cloudflare Browser Run refuses activation without explicit free-plan confirmation", () => {
  assert.throws(() => getBrowserProviderConfig({
    BROWSER_RUNTIME_PROVIDER: "cloudflare-browser-run",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_API_TOKEN: "a-secure-cloudflare-token-long-enough",
  }), /ZERO_COST_GUARD/);
});

test("Cloudflare Browser Run endpoint is bounded to ten minutes and requires the free-plan guard", async () => {
  const config = getBrowserProviderConfig({
    BROWSER_RUNTIME_PROVIDER: "cloudflare-browser-run",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_API_TOKEN: "a-secure-cloudflare-token-long-enough",
    CLOUDFLARE_BROWSER_RUN_FREE_PLAN_CONFIRMED: "true",
  });
  const endpoint = new URL(config.endpoint);
  assert.equal(endpoint.protocol, "wss:");
  assert.equal(endpoint.searchParams.get("keep_alive"), "600000");
  assert.equal(config.maxSessionLifetimeMs, 600_000);
  assert.equal(config.headers.Authorization, "Bearer a-secure-cloudflare-token-long-enough");
  assert.throws(() => getBrowserProviderConfig({
    BROWSER_RUNTIME_PROVIDER: "cloudflare-browser-run",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_API_TOKEN: "a-secure-cloudflare-token-long-enough",
    CLOUDFLARE_BROWSER_RUN_FREE_PLAN_CONFIRMED: "true",
    CLOUDFLARE_BROWSER_RUN_KEEP_ALIVE_MS: "1200000",
  }), /between 10 seconds and 10 minutes/);
});

test("remote browser provider uses Playwright's direct CDP connection", async () => {
  let call;
  const expected = { remote: true };
  const result = await connectBrowser({
    connectOverCDP: async (...args) => { call = args; return expected; },
  }, {
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    BROWSER_CDP_ENDPOINT: "wss://browser.example.test/devtools/browser",
    BROWSER_CDP_TOKEN: "a-secure-test-token-with-sufficient-length",
  });
  assert.equal(result, expected);
  assert.equal(call[0], "wss://browser.example.test/devtools/browser");
  assert.equal(call[1].headers.Authorization, "Bearer a-secure-test-token-with-sufficient-length");
});

test("CDP configuration rejects malformed endpoints, credentials, fragments, and weak production tokens", () => {
  const base = {
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    BROWSER_CDP_TOKEN: "a-secure-test-token-with-sufficient-length",
  };
  assert.throws(() => getBrowserProviderConfig({ ...base, BROWSER_CDP_ENDPOINT: "not-a-url" }), /valid WebSocket URL/);
  assert.throws(() => getBrowserProviderConfig({ ...base, BROWSER_CDP_ENDPOINT: "wss://user:pass@browser.example.test/devtools" }), /credentials, query parameters, or a fragment/);
  assert.throws(() => getBrowserProviderConfig({ ...base, BROWSER_CDP_ENDPOINT: "wss://browser.example.test/devtools#fragment" }), /query parameters, or a fragment/);
  assert.throws(() => getBrowserProviderConfig({ ...base, BROWSER_CDP_ENDPOINT: "wss://browser.example.test/devtools?token=secret" }), /query parameters, or a fragment/);
  assert.throws(() => getBrowserProviderConfig({
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    BROWSER_CDP_ENDPOINT: "wss://browser.example.test/devtools",
    BROWSER_CDP_TOKEN: "too-short",
  }), /must be configured/);
});

test("Cloudflare Browser Run validates account, token, and keep-alive boundaries", () => {
  const base = {
    BROWSER_RUNTIME_PROVIDER: "cloudflare-browser-run",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_API_TOKEN: "a-secure-cloudflare-token-long-enough",
    CLOUDFLARE_BROWSER_RUN_FREE_PLAN_CONFIRMED: "true",
  };
  assert.throws(() => getBrowserProviderConfig({ ...base, CLOUDFLARE_ACCOUNT_ID: "not-an-account-id" }), /32-character account ID/);
  assert.throws(() => getBrowserProviderConfig({ ...base, CLOUDFLARE_API_TOKEN: "short" }), /configured securely/);
  assert.throws(() => getBrowserProviderConfig({ ...base, CLOUDFLARE_BROWSER_RUN_KEEP_ALIVE_MS: "9999" }), /between 10 seconds and 10 minutes/);
  assert.throws(() => getBrowserProviderConfig({ ...base, CLOUDFLARE_BROWSER_RUN_KEEP_ALIVE_MS: "not-a-number" }), /between 10 seconds and 10 minutes/);
  assert.equal(getBrowserProviderConfig({ ...base, CLOUDFLARE_BROWSER_RUN_KEEP_ALIVE_MS: "10000" }).maxSessionLifetimeMs, 10_000);
  assert.equal(getBrowserProviderConfig({ ...base, CLOUDFLARE_BROWSER_RUN_KEEP_ALIVE_MS: "600000" }).maxSessionLifetimeMs, 600_000);
});

test("Cloudflare Browser Run adapter connects through authenticated CDP without enabling a paid path implicitly", async () => {
  let call;
  const expected = { remote: true };
  const token = "a-secure-cloudflare-token-long-enough";
  const result = await connectBrowser({
    connectOverCDP: async (...args) => { call = args; return expected; },
  }, {
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cloudflare-browser-run",
    BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED: "true",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_BROWSER_RUN_FREE_PLAN_CONFIRMED: "true",
    CLOUDFLARE_BROWSER_RUN_KEEP_ALIVE_MS: "120000",
  });
  assert.equal(result, expected);
  const endpoint = new URL(call[0]);
  assert.equal(endpoint.hostname, "api.cloudflare.com");
  assert.equal(endpoint.searchParams.get("keep_alive"), "120000");
  assert.equal(call[1].headers.Authorization, "Bearer " + token);
});

test("production local browser requires the isolated proxy service even when attestation is present", () => {
  assert.throws(() => getBrowserProviderConfig({
    NODE_ENV: "production",
    BROWSER_RUNTIME_EGRESS_ISOLATION_CONFIRMED: "true",
  }), /EGRESS_PROXY_SERVICE_REQUIRED/);
});

test("configured egress proxy URL rejects unsafe or malformed values", () => {
  for (const value of [
    "https://proxy.example.test:3128",
    "http://user:pass@proxy.example.test:3128",
    "http://proxy.example.test/path",
    "http://proxy.example.test",
  ]) {
    assert.throws(() => getBrowserProviderConfig({
      NODE_ENV: "test",
      BROWSER_EGRESS_PROXY_URL: value,
    }), /BROWSER_EGRESS_PROXY_URL/);
  }
});

test("local browser can use a separate proxy service without creating an in-process proxy", async () => {
  let launchOptions;
  const browser = { local: true, close: async () => {}, on: () => {} };
  const connected = await connectBrowser({
    launch: async (options) => { launchOptions = options; return browser; },
  }, {
    NODE_ENV: "test",
    BROWSER_EGRESS_PROXY_URL: "http://browser-egress-proxy:3128",
  });
  assert.equal(connected, browser);
  assert.equal(launchOptions.proxy.server, "http://browser-egress-proxy:3128");
  await closeBrowser(connected);
});


test("all registered provider adapters satisfy the shared connect/close lifecycle", async () => {
  const calls = [];
  let nextBrowserId = 0;
  const chromium = {
    async launch(options) {
      calls.push({ operation: "launch", options });
      return createBrowser();
    },
    async connectOverCDP(endpoint, options) {
      calls.push({ operation: "connectOverCDP", endpoint, options });
      return createBrowser();
    },
  };
  function createBrowser() {
    const id = ++nextBrowserId;
    return {
      id,
      closed: false,
      async close() {
        this.closed = true;
        calls.push({ operation: "close", id });
      },
      on() {},
    };
  }

  const cases = [
    {
      id: "local",
      env: {
        NODE_ENV: "test",
        BROWSER_EGRESS_PROXY_URL: "http://egress-proxy.test:3128",
      },
    },
    {
      id: "cdp",
      env: {
        NODE_ENV: "test",
        BROWSER_RUNTIME_PROVIDER: "cdp",
        BROWSER_CDP_ENDPOINT: "wss://cdp.example.test/devtools/browser",
        BROWSER_CDP_TOKEN: "test-cdp-token-with-sufficient-length",
      },
    },
    {
      id: "cloudflare-browser-run",
      env: {
        NODE_ENV: "test",
        BROWSER_RUNTIME_PROVIDER: "cloudflare-browser-run",
        CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        CLOUDFLARE_API_TOKEN: "test-cloudflare-token-with-sufficient-length",
        CLOUDFLARE_BROWSER_RUN_FREE_PLAN_CONFIRMED: "true",
        CLOUDFLARE_BROWSER_RUN_KEEP_ALIVE_MS: "120000",
      },
    },
  ];

  for (const providerCase of cases) {
    const config = getBrowserProviderConfig(providerCase.env);
    const adapters = (await import("./browser-provider.mjs"))
      .createBrowserProviderAdapters(chromium, config, providerCase.env);
    const adapter = adapters.find((candidate) => candidate.id === providerCase.id);

    assert.ok(adapter, "missing adapter: " + providerCase.id);
    assert.equal(typeof adapter.connect, "function");
    assert.equal(typeof adapter.close, "function");

    const browser = await adapter.connect();
    assert.equal(browser.closed, false);
    await adapter.close(browser);
    assert.equal(browser.closed, true);
  }

  assert.deepEqual(
    calls.filter((call) => call.operation === "close").map((call) => call.id),
    [1, 2, 3],
  );
  assert.equal(calls.filter((call) => call.operation === "launch").length, 1);
  assert.equal(calls.filter((call) => call.operation === "connectOverCDP").length, 2);
});

test("remote adapter close preserves provider shutdown errors", async () => {
  const expected = new Error("provider shutdown failed");
  const env = {
    NODE_ENV: "test",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_CDP_ENDPOINT: "wss://cdp.example.test/devtools/browser",
  };
  const chromium = {
    connectOverCDP: async () => ({
      async close() {
        throw expected;
      },
    }),
  };
  const { createBrowserProviderAdapters } = await import("./browser-provider.mjs");
  const adapter = createBrowserProviderAdapters(chromium, getBrowserProviderConfig(env), env)
    .find((candidate) => candidate.id === "cdp");
  const browser = await adapter.connect();

  await assert.rejects(adapter.close(browser), (error) => error === expected);
});
