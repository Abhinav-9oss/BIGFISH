import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("browser runtime authenticates, creates isolated sessions and blocks private network targets", async () => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  const token = "test-browser-runtime-token-with-at-least-32-characters";
  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = spawn(process.execPath, [runtimeFile], {
    env: { ...process.env, PORT: String(port), BROWSER_RUNTIME_TOKEN: token, MAX_BROWSER_SESSIONS: "2" },
    stdio: "ignore",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const request = (path, body, extraHeaders = headers) => fetch(baseUrl + path, {
    method: "POST", headers: extraHeaders, body: JSON.stringify(body),
  });

  try {
    let ready = false;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Browser runtime exited before readiness");
      try {
        const response = await fetch(baseUrl + "/health", { headers });
        if (response.ok) { ready = true; break; }
      } catch { /* Wait for Chromium and HTTP server startup. */ }
      await delay(100);
    }
    assert.equal(ready, true, "runtime should become healthy after Chromium starts");

    const unauthorized = await fetch(baseUrl + "/health");
    assert.equal(unauthorized.status, 401);

    const badWorkspace = await request("/v1/browser/sessions", { workspaceId: "../other" });
    assert.equal(badWorkspace.status, 400);

    const created = await request("/v1/browser/sessions", { workspaceId: "workspace-a" });
    assert.equal(created.status, 201);
    const session = await created.json();
    assert.equal(typeof session.sessionId, "string");

    const crossWorkspace = await request("/v1/browser/tasks", {
      workspaceId: "workspace-b", sessionId: session.sessionId,
      steps: [{ type: "navigate", url: "https://example.com" }],
    });
    assert.equal(crossWorkspace.status, 404);

    const privateTarget = await request("/v1/browser/tasks", {
      workspaceId: "workspace-a", sessionId: session.sessionId,
      steps: [{ type: "navigate", url: "http://127.0.0.1:8787/private" }],
    });
    assert.equal(privateTarget.status, 422);
    assert.equal((await privateTarget.json()).error, "PRIVATE_NETWORK_TARGET_BLOCKED");

    const unsupportedScheme = await request("/v1/browser/tasks", {
      workspaceId: "workspace-a", sessionId: session.sessionId,
      steps: [{ type: "navigate", url: "file:///etc/passwd" }],
    });
    assert.equal(unsupportedScheme.status, 422);

    const invalidStep = await request("/v1/browser/tasks", {
      workspaceId: "workspace-a", sessionId: session.sessionId,
      steps: [{ type: "evaluate", script: "1+1" }],
    });
    assert.equal(invalidStep.status, 400);

    const closed = await request("/v1/browser/sessions/close", {
      workspaceId: "workspace-a", sessionId: session.sessionId,
    });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json()).closed, true);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(3000)]);
  }
});
