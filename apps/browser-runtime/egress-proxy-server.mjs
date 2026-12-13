import { createPinnedEgressProxy } from "./egress-proxy.mjs";

const host = process.env.EGRESS_PROXY_HOST || "0.0.0.0";
const port = Number(process.env.EGRESS_PROXY_PORT || 3128);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("EGRESS_PROXY_PORT must be an integer between 1 and 65535");
}

const proxy = await createPinnedEgressProxy({
  listenHost: host,
  listenPort: port,
});

console.log(JSON.stringify({
  event: "bigfish.browser_egress_proxy.started",
  host,
  port,
}));

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await proxy.close();
}
process.once("SIGTERM", () => { void shutdown().then(() => process.exit(0)); });
process.once("SIGINT", () => { void shutdown().then(() => process.exit(0)); });
