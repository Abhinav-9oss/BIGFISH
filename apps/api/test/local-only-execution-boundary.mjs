import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const apiEntry = readFileSync(resolve(here, "../src/index.ts"), "utf8");
const wrangler = readFileSync(resolve(here, "../wrangler.toml"), "utf8");

assert.match(apiEntry, /\/v1\/schedules\/dispatch-due/);
assert.match(apiEntry, /REMOTE_BROWSER_EXECUTION_DISABLED/);
assert.match(apiEntry, /LOCAL_ONLY_BROWSER_NODE_REQUIRED/);
assert.match(apiEntry, /browserRuntimeConfigured:\s*false/);
assert.doesNotMatch(apiEntry, /runAgentWorker|handleOutboundWorkerRequest/);
assert.doesNotMatch(apiEntry, /async scheduled\s*\(/);
assert.match(wrangler, /\[triggers\]\s*crons\s*=\s*\[\]/);

process.stdout.write("Local-only execution boundary checks passed.\n");
