import assert from "node:assert/strict";
import { test } from "node:test";
import { connectBrowser, getBrowserProviderConfig } from "./browser-provider.mjs";

test("local browser provider remains the default and preserves sandboxing", async () => {
  const config = getBrowserProviderConfig({ NODE_ENV: "production" });
  assert.equal(config.provider, "local");
  assert.equal(config.remote, false);
  assert.equal(config.maxSessionLifetimeMs, 900_000);
  let launchOptions;
  const browser = { local: true };
  const connected = await connectBrowser({
    launch: async (options) => { launchOptions = options; return browser; },
  }, { NODE_ENV: "production" });
  assert.equal(connected, browser);
  assert.equal(launchOptions.chromiumSandbox, true);
});

test("generic remote CDP requires WSS and authenticated production configuration", () => {
  assert.throws(() => getBrowserProviderConfig({
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_CDP_ENDPOINT: "ws://127.0.0.1:9222/devtools/browser",
    BROWSER_CDP_TOKEN: "a-secure-test-token-with-sufficient-length",
  }), /secure WSS/);

  const config = getBrowserProviderConfig({
    NODE_ENV: "production",
    BROWSER_RUNTIME_PROVIDER: "cdp",
    BROWSER_CDP_ENDPOINT: "wss://browser.example.test/devtools/browser",
    BROWSER_CDP_TOKEN: "a-secure-test-token-with-sufficient-length",
  });
  assert.equal(config.remote, true);
  assert.equal(config.headers.Authorization, "Bearer a-secure-test-token-with-sufficient-length");
});

test("Cloudflare Browser Run refuses activation without explicit free-plan confirmation", () => {
  assert.throws(() => getBrowserProviderConfig({
    BROWSER_RUNTIME_PROVIDER: "cloudflare-browser-run",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_API_TOKEN: "a-secure-cloudflare-token-long-enough",
  }), /ZERO_COST_GUARD/);
});

test("Cloudflare Browser Run endpoint is bounded to ten minutes and requires the free-plan guard", async () => {
  const config = getBrowserProviderConfig({
    BROWSER_RUNTIME_PROVIDER: "cloudflare-browser-run",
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
    BROWSER_CDP_ENDPOINT: "wss://browser.example.test/devtools/browser",
    BROWSER_CDP_TOKEN: "a-secure-test-token-with-sufficient-length",
  });
  assert.equal(result, expected);
  assert.equal(call[0], "wss://browser.example.test/devtools/browser");
  assert.equal(call[1].headers.Authorization, "Bearer a-secure-test-token-with-sufficient-length");
});
