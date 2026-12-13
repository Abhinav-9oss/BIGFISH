import { connectCloudflareBrowserRun } from "./cloudflare-browser-run.mjs";

/**
 * Browser process adapter.
 *
 * The HTTP runtime owns session policy; this module owns only the connection
 * to the underlying Chromium process. Provider credentials are read from
 * runtime secrets and are never committed to source control.
 */
export async function connectBrowser({ chromium, env = process.env, testOnlyNoSandbox = false, fetchImpl = globalThis.fetch }) {
  if (!chromium || typeof chromium.launch !== "function" || typeof chromium.connectOverCDP !== "function") {
    throw new TypeError("A Playwright Chromium browser type is required.");
  }

  const provider = (env.BROWSER_PROVIDER || "local").trim().toLowerCase();

  if (provider === "local") {
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: !testOnlyNoSandbox,
      args: ["--disable-dev-shm-usage"],
    });
    return { browser, provider };
  }

  if (provider === "cloudflare-browser-run") {
    return connectCloudflareBrowserRun({ chromium, env, fetchImpl });
  }

  if (provider === "remote-cdp") {
    const endpoint = (env.BROWSER_RUNTIME_CDP_URL || "").trim();
    if (!endpoint) {
      throw new Error("BROWSER_RUNTIME_CDP_URL is required when BROWSER_PROVIDER=remote-cdp.");
    }

    let parsed;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error("BROWSER_RUNTIME_CDP_URL must be a valid WebSocket URL.");
    }
    if (parsed.protocol !== "wss:" || parsed.username || parsed.password || parsed.hash) {
      throw new Error("BROWSER_RUNTIME_CDP_URL must use secure wss:// without URL credentials or fragments.");
    }

    // The endpoint may contain a provider-issued query credential. Never log it.
    let browser;
    try {
      browser = await chromium.connectOverCDP(endpoint, { timeout: 15_000 });
    } catch {
      // Provider errors can echo the credential-bearing endpoint; never forward them to logs.
      throw new Error("Remote Chromium connection failed. Check the provider endpoint and runtime network access.");
    }
    if (!browser || typeof browser.newContext !== "function" || typeof browser.isConnected !== "function"
        || !browser.isConnected()) {
      await browser?.close?.().catch(() => {});
      throw new Error("Remote Chromium did not expose a connected Playwright browser.");
    }
    return { browser, provider };
  }

  throw new Error(`Unsupported BROWSER_PROVIDER "${provider}". Use "local", "remote-cdp", or "cloudflare-browser-run".`);
}
