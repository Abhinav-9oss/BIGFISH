import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("runtime rejects malformed requests and safely caps concurrency", async () => {
  const upstream = createServer(async (req, res) => {
    if (req.url === "/api/tags") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "qwen2.5:3b" }] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      await delay(250);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress === "object");

  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const probeAddress = probe.address();
  assert.ok(probeAddress && typeof probeAddress === "object");
  const port = probeAddress.port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  const token = "test-runtime-token-that-is-at-least-32-characters";
  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = spawn(process.execPath, [runtimeFile], {
    env: {
      ...process.env,
      PORT: String(port),
      LOCAL_RUNTIME_TOKEN: token,
      OLLAMA_BASE_URL: `http://127.0.0.1:${upstreamAddress.port}`,
      LOCAL_MODEL_IDS: "qwen2.5:3b",
      MAX_CONCURRENCY: "not-a-number",
    },
    stdio: "ignore",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const payload = { model: "qwen2.5:3b", messages: [{ role: "user", content: "hello" }], max_tokens: 32, stream: false };

  try {
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Runtime exited before readiness");
      try {
        const response = await fetch(baseUrl + "/health", { headers });
        if (response.ok) { ready = true; break; }
      } catch { /* Wait for the runtime to bind its port. */ }
      await delay(50);
    }
    assert.equal(ready, true, "runtime should become healthy");

    const invalidRole = await fetch(baseUrl + "/v1/chat/completions", {
      method: "POST", headers,
      body: JSON.stringify({ ...payload, messages: [{ role: "tool", content: "blocked" }] }),
    });
    assert.equal(invalidRole.status, 400);

    const invalidTokens = await fetch(baseUrl + "/v1/chat/completions", {
      method: "POST", headers, body: JSON.stringify({ ...payload, max_tokens: -1 }),
    });
    assert.equal(invalidTokens.status, 400);

    const first = fetch(baseUrl + "/v1/chat/completions", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    await delay(40);
    const second = await fetch(baseUrl + "/v1/chat/completions", {
      method: "POST", headers, body: JSON.stringify(payload),
    });
    assert.equal(second.status, 429, "invalid concurrency must safely default to one");
    assert.equal((await first).status, 200);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(1000)]);
    await new Promise((resolve) => upstream.close(() => resolve()));
  }
});
