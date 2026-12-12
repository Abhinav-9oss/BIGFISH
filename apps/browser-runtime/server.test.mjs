import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("Playwright runtime authenticates, isolates sessions, inspects pages and blocks private targets", async () => {
  const token = "test-browser-runtime-token-with-more-than-32-characters";
  const probe = await import("node:net").then(({ createServer }) => createServer());
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  const child = spawn(process.execPath, [runtimeFile], {
    env: {
      ...process.env,
      PORT: String(port),
      BROWSER_RUNTIME_TOKEN: token,
      BROWSER_MAX_SESSIONS: "1",
      BROWSER_SESSION_TTL_MS: "60000",
    },
    stdio: "ignore",
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = (path, body = {}) => fetch(baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) });

  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Browser runtime exited before readiness");
      try {
        const response = await fetch(baseUrl + "/health", { headers });
        if (response.ok) { ready = true; break; }
      } catch { /* Wait for Chromium and HTTP server startup. */ }
      await delay(100);
    }
    assert.equal(ready, true, "browser runtime should become healthy");

    const unauthenticated = await fetch(baseUrl + "/health");
    assert.equal(unauthenticated.status, 401);

    const created = await post("/v1/sessions");
    assert.equal(created.status, 201);
    const { sessionId } = await created.json();
    assert.equal(typeof sessionId, "string");

    const capacity = await post("/v1/sessions");
    assert.equal(capacity.status, 429);

    const inspected = await post("/v1/inspect", { sessionId });
    assert.equal(inspected.status, 200);
    const inspectedBody = await inspected.json();
    assert.equal(inspectedBody.snapshot.url, "about:blank");
    assert.ok(Array.isArray(inspectedBody.snapshot.links));
    assert.ok(Array.isArray(inspectedBody.snapshot.inputs));

    const screenshot = await post("/v1/screenshot", { sessionId });
    assert.equal(screenshot.status, 200);
    assert.equal(screenshot.headers.get("content-type"), "image/png");
    const png = Buffer.from(await screenshot.arrayBuffer());
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    const privateTarget = await post("/v1/navigate", { sessionId, url: "http://127.0.0.1/" });
    assert.equal(privateTarget.status, 403);
    assert.equal((await privateTarget.json()).error, "PRIVATE_NETWORK_TARGET_BLOCKED");

    const localHostname = await post("/v1/navigate", { sessionId, url: "http://service.local/" });
    assert.equal(localHostname.status, 403);

    const unsafeScheme = await post("/v1/navigate", { sessionId, url: "file:///etc/passwd" });
    assert.equal(unsafeScheme.status, 400);

    for (const blockedUrl of [
      "http://[::1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.0.2.10/",
      "http://198.51.100.10/",
      "http://203.0.113.10/",
      "http://[::ffff:127.0.0.1]/",
    ]) {
      const blocked = await post("/v1/navigate", { sessionId, url: blockedUrl });
      assert.equal(blocked.status, 403, `private or reserved target must be blocked: ${blockedUrl}`);
    }

    const credentialUrl = await post("/v1/navigate", { sessionId, url: "https://user:pass@example.com/" });
    assert.equal(credentialUrl.status, 400);

    const closed = await fetch(baseUrl + "/v1/sessions/" + sessionId, { method: "DELETE", headers });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json()).closed, true);

    const missing = await post("/v1/inspect", { sessionId });
    assert.equal(missing.status, 404);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(2000)]);
  }
});
