import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserProviderRegistry } from "./provider-registry.mjs";

test("provider registry exposes only registered adapters", () => {
  const local = { id: "local", connect: async () => "browser", close: async () => {} };
  const remote = { id: "remote", connect: async () => "remote-browser", close: async () => {} };
  const registry = createBrowserProviderRegistry([local, remote]);

  assert.deepEqual(registry.ids(), ["local", "remote"]);
  assert.equal(registry.has("local"), true);
  assert.equal(registry.has("missing"), false);
  assert.equal(registry.get("local").id, "local");
  assert.throws(() => registry.get("missing"), /Unsupported BROWSER_RUNTIME_PROVIDER/);
});

test("provider registry rejects incomplete adapters", () => {
  assert.throws(() => createBrowserProviderRegistry([{ id: "local", connect() {} }]), /connect\(\), and close\(\)/);
  assert.throws(() => createBrowserProviderRegistry([{ connect() {}, close() {} }]), /non-empty id/);
});

test("provider registry rejects duplicate provider identifiers", () => {
  const adapter = { id: "local", connect: async () => {}, close: async () => {} };
  assert.throws(() => createBrowserProviderRegistry([adapter, adapter]), /Duplicate browser provider adapter/);
});
