import { createWorkerClient, runLoop } from "./worker.mjs";

const client = createWorkerClient(process.env);
const shutdown = new AbortController();
for (const event of ["SIGINT", "SIGTERM"]) {
  process.on(event, () => shutdown.abort());
}
console.log(JSON.stringify({ event: "bigfish.outbound_worker.started", workerId: client.workerId, workspaceId: client.workspaceId }));
await runLoop(client, {
  signal: shutdown.signal,
  logger: (event) => console.log(JSON.stringify(event)),
});
console.log(JSON.stringify({ event: "bigfish.outbound_worker.stopped" }));
