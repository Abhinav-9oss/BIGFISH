import { createPinnedEgressProxy } from "./egress-proxy.mjs";
import { createBrowserProviderRegistry } from "./provider-registry.mjs";

const proxiesByBrowser = new WeakMap();
const adaptersByBrowser = new WeakMap();

function parseEgressProxyUrl(raw) {
  if (!raw) return null;
  let url;
  try { url = new URL(raw); }
  catch { throw new Error("BROWSER_EGRESS_PROXY_URL must be a valid HTTP proxy URL"); }
  if (url.protocol !== "http:" || !url.hostname || !url.port || url.username || url.password
      || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("BROWSER_EGRESS_PROXY_URL must be an HTTP origin with an explicit port and no credentials or path");
  }
  return url.origin;
}

export function getBrowserProviderConfig(env = process.env) {
  const provider = env.BROWSER_RUNTIME_PROVIDER || "local";

  if (provider === "local") {
    const egressProxyUrl = parseEgressProxyUrl(env.BROWSER_EGRESS_PROXY_URL || "");
    if (env.NODE_ENV === "production" && env.BROWSER_RUNTIME_EGRESS_ISOLATION_CONFIRMED !== "true") {
      throw new Error("EGRESS_ISOLATION_GUARD: production local Chromium requires verified host-level egress isolation");
    }
    if (env.NODE_ENV === "production" && !egressProxyUrl) {
      throw new Error("EGRESS_PROXY_SERVICE_REQUIRED: production local Chromium must use the separately isolated egress proxy service");
    }
    return { provider, remote: false, egressProxyUrl, maxSessionLifetimeMs: 900_000 };
  }

  if (provider === "cdp") {
    if (env.NODE_ENV === "production" && env.BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED !== "true") {
      throw new Error("REMOTE_EGRESS_ISOLATION_GUARD: production CDP requires verified provider-host egress isolation");
    }
    const rawEndpoint = env.BROWSER_CDP_ENDPOINT || "";
    let endpoint;
    try { endpoint = new URL(rawEndpoint); }
    catch { throw new Error("BROWSER_CDP_ENDPOINT must be a valid WebSocket URL"); }
    if (endpoint.protocol !== "wss:" && !(env.NODE_ENV === "test" && endpoint.protocol === "ws:")) {
      throw new Error("CDP endpoint must use secure WSS outside isolated tests");
    }
    if (endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
      throw new Error("CDP endpoint must not contain credentials, query parameters, or a fragment");
    }
    const token = env.BROWSER_CDP_TOKEN || "";
    if (env.NODE_ENV === "production" && token.length < 24) {
      throw new Error("BROWSER_CDP_TOKEN must be configured for remote CDP");
    }
    return {
      provider,
      remote: true,
      endpoint: endpoint.toString(),
      headers: token ? { Authorization: "Bearer " + token } : {},
      maxSessionLifetimeMs: 900_000,
    };
  }

  if (provider === "cloudflare-browser-run") {
    const accountId = env.CLOUDFLARE_ACCOUNT_ID || "";
    const token = env.CLOUDFLARE_API_TOKEN || "";
    if (!/^[a-f0-9]{32}$/i.test(accountId)) {
      throw new Error("CLOUDFLARE_ACCOUNT_ID must be a 32-character account ID");
    }
    if (token.length < 24) throw new Error("CLOUDFLARE_API_TOKEN must be configured securely");
    if (env.CLOUDFLARE_BROWSER_RUN_FREE_PLAN_CONFIRMED !== "true") {
      throw new Error("ZERO_COST_GUARD: confirm the Cloudflare Workers Free plan before enabling Browser Run");
    }
    if (env.NODE_ENV === "production" && env.BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED !== "true") {
      throw new Error("REMOTE_EGRESS_ISOLATION_GUARD: production Browser Run requires verified provider-host egress isolation");
    }
    const keepAliveMs = Number(env.CLOUDFLARE_BROWSER_RUN_KEEP_ALIVE_MS || 600_000);
    if (!Number.isInteger(keepAliveMs) || keepAliveMs < 10_000 || keepAliveMs > 600_000) {
      throw new Error("Cloudflare Browser Run keep-alive must be between 10 seconds and 10 minutes for the zero-cost guard");
    }
    const endpoint = new URL(
      "wss://api.cloudflare.com/client/v4/accounts/" + accountId + "/browser-run/devtools/browser",
    );
    endpoint.searchParams.set("keep_alive", String(keepAliveMs));
    return {
      provider,
      remote: true,
      endpoint: endpoint.toString(),
      headers: { Authorization: "Bearer " + token },
      maxSessionLifetimeMs: keepAliveMs,
    };
  }

  throw new Error("Unsupported BROWSER_RUNTIME_PROVIDER: " + provider);
}

/**
 * Build adapters for the available runtime implementations. Adding a provider
 * means implementing this contract; session management does not change.
 */
export function createBrowserProviderAdapters(chromium, config, env = process.env) {
  const local = {
    id: "local",
    async connect() {
      const testOnlyNoSandbox = env.NODE_ENV === "test" && env.BROWSER_RUNTIME_TEST_ALLOW_NO_SANDBOX === "1";
      const proxy = config.egressProxyUrl ? null : await createPinnedEgressProxy({
        allowLoopbackForTests: env.NODE_ENV === "test" && env.BROWSER_RUNTIME_TEST_ALLOW_LOCALHOST === "1",
      });
      try {
        const browser = await chromium.launch({
          headless: true,
          chromiumSandbox: !testOnlyNoSandbox,
          proxy: { server: config.egressProxyUrl || proxy.url, bypass: "<-loopback>" },
          args: [
            "--disable-dev-shm-usage",
            "--disable-quic",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          ],
        });
        if (proxy) proxiesByBrowser.set(browser, proxy);
        browser.on?.("disconnected", () => { void proxy?.close().catch(() => {}); });
        return browser;
      } catch (error) {
        await proxy?.close();
        throw error;
      }
    },
    async close(browser) {
      const proxy = proxiesByBrowser.get(browser);
      proxiesByBrowser.delete(browser);
      try {
        await browser.close();
      } finally {
        await proxy?.close();
      }
    },
  };

  const remoteAdapter = (id) => ({
    id,
    async connect() {
      return chromium.connectOverCDP(config.endpoint, { headers: config.headers });
    },
    async close(browser) {
      await browser?.close();
    },
  });

  return [local, remoteAdapter("cdp"), remoteAdapter("cloudflare-browser-run")];
}

export async function connectBrowser(chromium, env = process.env) {
  const config = getBrowserProviderConfig(env);
  const registry = createBrowserProviderRegistry(createBrowserProviderAdapters(chromium, config, env));
  const adapter = registry.get(config.provider);
  const browser = await adapter.connect();
  if (browser && (typeof browser === "object" || typeof browser === "function")) {
    adaptersByBrowser.set(browser, adapter);
  }
  return browser;
}

export async function closeBrowser(browser) {
  if (!browser) return;
  const adapter = adaptersByBrowser.get(browser);
  adaptersByBrowser.delete(browser);
  if (adapter) {
    await adapter.close(browser);
    return;
  }
  await browser.close();
}
