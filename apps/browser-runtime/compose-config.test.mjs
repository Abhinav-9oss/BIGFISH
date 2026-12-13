import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("runtime Compose forwards provider selection and the secret CDP endpoint", async () => {
  const compose = await readFile(new URL("../../docker-compose.runtime.yml", import.meta.url), "utf8");
  const browserService = compose.split("\n  browser-runtime:\n")[1]?.split("\n  cloudflared:\n")[0] ?? "";

  assert.match(browserService, /BROWSER_PROVIDER:\s*\$\{BROWSER_PROVIDER:-local\}/);
  assert.match(browserService, /BROWSER_RUNTIME_CDP_URL:\s*\$\{BROWSER_RUNTIME_CDP_URL:-\}/);
  assert.match(browserService, /BROWSER_RUNTIME_TOKEN:\s*\$\{BROWSER_RUNTIME_TOKEN:\?Set BROWSER_RUNTIME_TOKEN in \.env\}/);
  assert.match(browserService, /CLOUDFLARE_ACCOUNT_ID:\s*\$\{CLOUDFLARE_ACCOUNT_ID:-\}/);
  assert.match(browserService, /CLOUDFLARE_API_TOKEN:\s*\$\{CLOUDFLARE_API_TOKEN:-\}/);
  assert.match(browserService, /BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS:\s*\$\{BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS:-600000\}/);
});

test("browser runtime Docker image copies every imported provider module", async () => {
  const dockerfile = await readFile(new URL("./Dockerfile", import.meta.url), "utf8");
  for (const module of [
    "server.mjs",
    "browser-provider.mjs",
    "browser-lifecycle.mjs",
    "cloudflare-browser-run.mjs",
    "provider-smoke.mjs",
  ]) {
    assert.ok(dockerfile.includes(`COPY ${module} ./${module}`), `Dockerfile must copy ${module}`);
  }
  const packageJson = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
  assert.equal(packageJson.scripts["smoke:provider"], "node provider-smoke.mjs");
});
