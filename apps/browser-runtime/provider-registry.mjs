/**
 * Runtime registry for browser providers.
 *
 * The runtime depends on this small adapter contract rather than provider SDKs.
 * Each adapter owns its connection lifecycle and security-specific setup.
 */
export function createBrowserProviderRegistry(adapters = []) {
  const providers = new Map();

  for (const adapter of adapters) {
    if (!adapter || typeof adapter.id !== "string" || !adapter.id.trim()
        || typeof adapter.connect !== "function" || typeof adapter.close !== "function") {
      throw new TypeError("Browser provider adapters require a non-empty id, connect(), and close()");
    }
    if (providers.has(adapter.id)) {
      throw new Error("Duplicate browser provider adapter: " + adapter.id);
    }
    providers.set(adapter.id, Object.freeze(adapter));
  }

  return Object.freeze({
    get(providerId) {
      const adapter = providers.get(providerId);
      if (!adapter) throw new Error("Unsupported BROWSER_RUNTIME_PROVIDER: " + providerId);
      return adapter;
    },
    has(providerId) {
      return providers.has(providerId);
    },
    ids() {
      return [...providers.keys()];
    },
  });
}
