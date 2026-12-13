import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("Playwright runtime authenticates, isolates sessions, inspects pages and blocks private targets", async () => {
  const token = "test-browser-runtime-token-with-more-than-32-characters";
  let postRequests = 0;
  let signalSlowStarted;
  const slowStarted = new Promise((resolve) => { signalSlowStarted = resolve; });
  const fixture = createServer((req, res) => {
    if (req.method === "POST") postRequests += 1;
    const url = new URL(req.url || "/", "http://fixture.local");
    if (url.pathname === "/slow") {
      signalSlowStarted();
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>Slow page</title><body><h1>Slow navigation completed</h1></body>");
      }, 500);
      return;
    }
    let html = '<!doctype html><html><head><title>BIGFISH Fixture</title></head><body><h1>Browser runtime test page</h1><div style="display:none">hidden page instruction</div><a href="/next">Next page</a><form method="get" action="/search"><input type="search" name="q" placeholder="Search"></form><input type="password" name="accountSecret" value="never-expose-this-value"></body></html>';
    if (url.pathname === "/next") {
      html = '<!doctype html><html><head><title>Next page</title></head><body><h1>Followed link destination</h1></body></html>';
    } else if (url.pathname === "/search") {
      html = '<!doctype html><html><head><title>Search Results</title></head><body><h1>Results for ' + (url.searchParams.get("q") || "") + '</h1></body></html>';
    } else if (url.pathname === "/input-fixture") {
      html = '<!doctype html><html><head><title>Input fixture</title></head><body><input id="target" style="position:fixed;left:10px;top:10px" oninput="document.getElementById(\'result\').textContent=this.value"><p id="result"></p></body></html>';
    } else if (url.pathname === "/post-search") {
      html = '<!doctype html><html><head><title>POST Search</title></head><body><form method="post" action="/search"><input type="search" name="q"></form></body></html>';
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const fixtureAddress = fixture.address();
  assert.ok(fixtureAddress && typeof fixtureAddress === "object");

  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  let childStderr = "";
  const child = spawn(process.execPath, [runtimeFile], {
    env: {
      ...process.env,
      PORT: String(port),
      BROWSER_RUNTIME_TOKEN: token,
      NODE_ENV: "test",
      BROWSER_RUNTIME_TEST_ALLOW_NO_SANDBOX: "1",
      BROWSER_RUNTIME_TEST_ALLOW_LOCALHOST: "1",
      BROWSER_MAX_SESSIONS: "1",
      BROWSER_SESSION_TTL_MS: "60000",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { childStderr += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = (path, body = {}) => fetch(baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) });

  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Browser runtime exited before readiness: " + childStderr);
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

    const slowNavigation = post("/v1/navigate", {
      sessionId, url: `http://127.0.0.1:${fixtureAddress.port}/slow`,
    });
    await slowStarted;
    const overlappingInspect = await post("/v1/inspect", { sessionId });
    assert.equal(overlappingInspect.status, 409, "overlapping operations on one browser session must be rejected");
    assert.equal((await overlappingInspect.json()).error, "SESSION_BUSY");
    assert.equal((await slowNavigation).status, 200, "the original operation should finish normally");

    const inspected = await post("/v1/inspect", { sessionId });
    assert.equal(inspected.status, 200);
    const inspectedBody = await inspected.json();
    assert.equal(inspectedBody.snapshot.title, "Slow page");
    assert.ok(Array.isArray(inspectedBody.snapshot.links));
    assert.ok(Array.isArray(inspectedBody.snapshot.inputs));

    const inputReady = await post("/v1/navigate", { sessionId, url: `http://127.0.0.1:${fixtureAddress.port}/input-fixture` });
    assert.equal(inputReady.status, 200);
    const clicked = await post("/v1/input", { sessionId, kind: "click", x: 45, y: 25 });
    assert.equal(clicked.status, 200);
    const typed = await post("/v1/input", { sessionId, kind: "text", text: "NEXUS browser input" });
    assert.equal(typed.status, 200);
    const typedBody = await typed.json();
    assert.ok(typedBody.snapshot.text.includes("NEXUS browser input"));
    const pressed = await post("/v1/input", { sessionId, kind: "key", key: "Enter" });
    assert.equal(pressed.status, 200);
    const selectAll = await post("/v1/input", { sessionId, kind: "key", key: "Control+A" });
    assert.equal(selectAll.status, 200);
    const replacedText = await post("/v1/input", { sessionId, kind: "text", text: "replacement text" });
    assert.equal(replacedText.status, 200);
    const replacedBody = await replacedText.json();
    assert.ok(replacedBody.snapshot.text.includes("replacement text"));
    assert.equal(replacedBody.snapshot.text.includes("NEXUS browser input"), false);
    const reverseTab = await post("/v1/input", { sessionId, kind: "key", key: "Shift+Tab" });
    assert.equal(reverseTab.status, 200);
    const scrolled = await post("/v1/input", { sessionId, kind: "scroll", deltaX: 0, deltaY: 200 });
    assert.equal(scrolled.status, 200);
    const invalidKey = await post("/v1/input", { sessionId, kind: "key", key: "Control+L" });
    assert.equal(invalidKey.status, 400);
    const invalidCoordinates = await post("/v1/input", { sessionId, kind: "click", x: 5000, y: 25 });
    assert.equal(invalidCoordinates.status, 400);

    const screenshot = await post("/v1/screenshot", { sessionId });
    assert.equal(screenshot.status, 200);
    assert.equal(screenshot.headers.get("content-type"), "image/png");
    const png = Buffer.from(await screenshot.arrayBuffer());
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    const privateTarget = await post("/v1/navigate", { sessionId, url: "http://127.0.0.2/" });
    assert.equal(privateTarget.status, 403);
    assert.equal((await privateTarget.json()).error, "PRIVATE_NETWORK_TARGET_BLOCKED");

    const navigation = await post("/v1/navigate", { sessionId, url: `http://127.0.0.1:${fixtureAddress.port}/` });
    assert.equal(navigation.status, 200);
    const navigationBody = await navigation.json();
    assert.equal(navigationBody.snapshot.title, "BIGFISH Fixture");
    assert.ok(navigationBody.snapshot.headings.some((heading) => heading.text === "Browser runtime test page"));
    assert.ok(navigationBody.snapshot.links.some((link) => link.text === "Next page"));
    assert.ok(navigationBody.snapshot.inputs.some((input) => input.type === "password"));
    assert.equal(navigationBody.snapshot.text.includes("hidden page instruction"), false);
    assert.equal(JSON.stringify(navigationBody.snapshot).includes("never-expose-this-value"), false);

    const followed = await post("/v1/follow-link", { sessionId, index: 0 });
    assert.equal(followed.status, 200);
    const followedBody = await followed.json();
    assert.equal(followedBody.snapshot.title, "Next page");

    const backToFixture = await post("/v1/navigate", { sessionId, url: `http://127.0.0.1:${fixtureAddress.port}/` });
    assert.equal(backToFixture.status, 200);
    const searched = await post("/v1/search", { sessionId, query: "safe test" });
    assert.equal(searched.status, 200);
    const searchedBody = await searched.json();
    assert.equal(searchedBody.snapshot.title, "Search Results");
    assert.ok(searchedBody.snapshot.text.includes("Results for safe test"));

    const postSearchPage = await post("/v1/navigate", { sessionId, url: `http://127.0.0.1:${fixtureAddress.port}/post-search` });
    assert.equal(postSearchPage.status, 200);
    const unsafeSearch = await post("/v1/search", { sessionId, query: "must not submit" });
    assert.equal(unsafeSearch.status, 422);
    assert.equal(postRequests, 0, "search tool must never submit a POST form");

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
      "http://[2001:db8::1]/",
      "http://[2001:10::1]/",
      "http://[2002:7f00:1::1]/",
      "http://[3fff::1]/",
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

    const simultaneous = await Promise.all([post("/v1/sessions"), post("/v1/sessions")]);
    assert.deepEqual(simultaneous.map((response) => response.status).sort(), [201, 429]);
    const concurrentSession = await simultaneous.find((response) => response.status === 201).json();
    const concurrentClose = await fetch(baseUrl + "/v1/sessions/" + concurrentSession.sessionId, { method: "DELETE", headers });
    assert.equal(concurrentClose.status, 200);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(2000)]);
    await new Promise((resolve) => fixture.close(() => resolve()));
  }
});


test("browser sessions have a hard lifetime even when idle access renews the TTL", async () => {
  const token = "test-hard-lifetime-token-with-more-than-32-characters";
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));

  const runtimeFile = fileURLToPath(new URL("./server.mjs", import.meta.url));
  let childStderr = "";
  const child = spawn(process.execPath, [runtimeFile], {
    env: {
      ...process.env,
      PORT: String(port),
      BROWSER_RUNTIME_TOKEN: token,
      NODE_ENV: "test",
      BROWSER_RUNTIME_TEST_ALLOW_NO_SANDBOX: "1",
      BROWSER_SESSION_TTL_MS: "60000",
      BROWSER_SESSION_MAX_LIFETIME_MS: "1500",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { childStderr += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (child.exitCode !== null) throw new Error("Browser runtime exited before readiness: " + childStderr);
      try {
        const response = await fetch(baseUrl + "/health", { headers });
        if (response.ok) { ready = true; break; }
      } catch { /* Wait for Chromium and HTTP server startup. */ }
      await delay(100);
    }
    assert.equal(ready, true);
    const created = await fetch(baseUrl + "/v1/sessions", { method: "POST", headers, body: "{}" });
    assert.equal(created.status, 201);
    const { sessionId } = await created.json();
    await delay(1700);
    const expired = await fetch(baseUrl + "/v1/inspect", {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId }),
    });
    assert.equal(expired.status, 410);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), delay(2000)]);
  }
});
