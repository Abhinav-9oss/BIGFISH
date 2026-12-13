/**
 * Track the lifetime of a connected Playwright browser.
 * A disconnect invalidates every session; it is not silently treated as a
 * healthy runtime and this module never attempts to reconnect with stale credentials.
 */
export function watchBrowserConnection(browser, onDisconnect) {
  if (!browser || typeof browser.isConnected !== "function" || typeof browser.on !== "function") {
    throw new TypeError("A connected Playwright browser is required.");
  }
  let disconnected = !browser.isConnected();
  const handleDisconnect = () => {
    if (disconnected) return;
    disconnected = true;
    void onDisconnect();
  };
  browser.on("disconnected", handleDisconnect);
  return {
    isConnected: () => !disconnected && browser.isConnected(),
    dispose: () => browser.off?.("disconnected", handleDisconnect),
  };
}
