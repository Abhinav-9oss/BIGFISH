import assert from "node:assert/strict";
import { test } from "node:test";
import { EnvironmentSecretProvider } from "../.test-dist/environment-secret-provider.js";

test("returns only explicitly requested non-empty secret bindings", async () => {
  const provider = new EnvironmentSecretProvider({
    local_runtime_token: "local-secret",
    browser_runtime_token: "browser-secret",
  });
  assert.equal(await provider.getSecret("local_runtime_token"), "local-secret");
  assert.equal(await provider.getSecret("browser_runtime_token"), "browser-secret");
  assert.equal(await provider.getSecret("outbox_delivery_secret"), null);
});

test("treats missing and whitespace-only bindings as unavailable", async () => {
  const provider = new EnvironmentSecretProvider({
    local_runtime_token: "   ",
    browser_runtime_token: undefined,
  });
  assert.equal(await provider.getSecret("local_runtime_token"), null);
  assert.equal(await provider.getSecret("browser_runtime_token"), null);
});

test("does not expose arbitrary environment binding names", async () => {
  const provider = new EnvironmentSecretProvider({ local_runtime_token: "private" });
  assert.equal(await provider.getSecret("DATABASE_URL"), null);
  assert.equal(await provider.getSecret("__proto__"), null);
  assert.equal(await provider.getSecret("constructor"), null);
});


test("does not accept inherited secret bindings", async () => {
  const bindings = Object.create({ local_runtime_token: "inherited-secret" });
  const provider = new EnvironmentSecretProvider(bindings);
  assert.equal(await provider.getSecret("local_runtime_token"), null);
});
