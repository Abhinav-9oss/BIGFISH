import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("runtime Compose forwards provider selection and the secret CDP endpoint", async () => {
  const compose = await readFile(new URL("../../docker-compose.runtime.yml", import.meta.url), "utf8");
  const browserService = compose.split("\n  browser-runtime:\n")[1]?.split("\n  cloudflared:\n")[0] ?? "";

  assert.match(browserService, /BROWSER_PROVIDER:\s*\$\{BROWSER_PROVIDER:-local\}/);
  assert.match(browserService, /BROWSER_RUNTIME_CDP_URL:\s*\$\{BROWSER_RUNTIME_CDP_URL:-\}/);
  assert.match(browserService, /BROWSER_RUNTIME_TOKEN:\s*\$\{BROWSER_RUNTIME_TOKEN:\?Set BROWSER_RUNTIME_TOKEN in \.env\}/);
});
