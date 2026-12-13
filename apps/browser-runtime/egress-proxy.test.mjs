import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { test } from "node:test";
import net from "node:net";
import http from "node:http";
import { createPinnedEgressProxy, isPublicAddress, resolvePinnedAddress } from "./egress-proxy.mjs";

test("public address classification rejects private, loopback, link-local, and special ranges", () => {
  for (const address of [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254",
    "172.16.0.1", "192.168.1.1", "192.0.2.1", "198.51.100.1",
    "203.0.113.1", "192.0.0.1", "192.0.0.8", "192.0.0.170", "192.0.0.171",
    "224.0.0.1", "240.0.0.1", "::", "::1",
    "::ffff:127.0.0.1", "fc00::1", "fd12::1", "fe80::1", "ff02::1",
    "2001:db8::1", "2001:10::1", "2002:7f00:1::1", "3fff::1",
  ]) assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress("8.8.8.8"), true);
  assert.equal(isPublicAddress("192.0.0.9"), true);
  assert.equal(isPublicAddress("192.0.0.10"), true);
  assert.equal(isPublicAddress("192.31.196.1"), true);
  assert.equal(isPublicAddress("192.52.193.1"), true);
  assert.equal(isPublicAddress("192.175.48.1"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
});

test("DNS pinning chooses one public answer and rejects mixed public/private A or AAAA sets", async () => {
  let calls = 0;
  const pinned = await resolvePinnedAddress("example.test", {
    resolver: async (host, options) => {
      calls += 1;
      assert.equal(host, "example.test");
      assert.deepEqual(options, { all: true, verbatim: true });
      return [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:4700:4700::1111", family: 6 },
      ];
    },
  });
  assert.deepEqual(pinned, { address: "93.184.216.34", family: 4 });
  assert.equal(calls, 1);

  await assert.rejects(resolvePinnedAddress("mixed.example.test", {
    resolver: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.8", family: 4 },
    ],
  }), /EGRESS_PRIVATE_DESTINATION_BLOCKED/);

  await assert.rejects(resolvePinnedAddress("mixed-v6.example.test", {
    resolver: async () => [
      { address: "2606:4700:4700::1111", family: 6 },
      { address: "fd00::7", family: 6 },
    ],
  }), /EGRESS_PRIVATE_DESTINATION_BLOCKED/);

  await assert.rejects(resolvePinnedAddress("empty.example.test", {
    resolver: async () => [],
  }), /EGRESS_DNS_EMPTY_ANSWER/);
});

test("HTTPS CONNECT pins the actual socket to the validated IP, not a second hostname lookup", async () => {
  let resolverCalls = 0;
  let connectedTo;
  const proxy = await createPinnedEgressProxy({
    resolver: async () => {
      resolverCalls += 1;
      return [{ address: "93.184.216.34", family: 4 }];
    },
    connect: (options) => {
      connectedTo = options;
      const socket = new PassThrough();
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    },
  });
  const client = net.connect(Number(new URL(proxy.url).port), "127.0.0.1");
  try {
    await once(client, "connect");
    client.write("CONNECT browser.example.test:443 HTTP/1.1\r\nHost: browser.example.test:443\r\n\r\n");
    const [chunk] = await once(client, "data");
    assert.match(chunk.toString(), /^HTTP\/1\.1 200 Connection Established/);
    assert.equal(resolverCalls, 1);
    assert.deepEqual(connectedTo, {
      host: "93.184.216.34",
      family: 4,
      port: 443,
      allowHalfOpen: true,
    });
  } finally {
    client.destroy();
    await proxy.close();
  }
});

test("HTTPS CONNECT rejects a mixed DNS answer set before opening an upstream socket", async () => {
  let connected = false;
  const proxy = await createPinnedEgressProxy({
    resolver: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ],
    connect: () => { connected = true; throw new Error("must not connect"); },
  });
  const client = net.connect(Number(new URL(proxy.url).port), "127.0.0.1");
  try {
    await once(client, "connect");
    client.write("CONNECT mixed.example.test:443 HTTP/1.1\r\nHost: mixed.example.test:443\r\n\r\n");
    const [chunk] = await once(client, "data");
    assert.match(chunk.toString(), /^HTTP\/1\.1 403 Forbidden/);
    assert.equal(connected, false);
  } finally {
    client.destroy();
    await proxy.close();
  }
});

test("plain HTTP requests use the proxy's pinned loopback test fixture and preserve Host", async () => {
  const fixture = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(request.headers.host + " " + request.url);
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const fixtureAddress = fixture.address();
  assert.ok(fixtureAddress && typeof fixtureAddress === "object");
  const proxy = await createPinnedEgressProxy({ allowLoopbackForTests: true });
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.request({
        host: "127.0.0.1",
        port: Number(new URL(proxy.url).port),
        method: "GET",
        path: "http://127.0.0.1:" + fixtureAddress.port + "/pinned?x=1",
        headers: { host: "127.0.0.1:" + fixtureAddress.port },
      }, resolve);
      request.once("error", reject);
      request.end();
    });
    let body = "";
    for await (const chunk of response) body += chunk;
    assert.equal(response.statusCode, 200);
    assert.equal(body, "127.0.0.1:" + fixtureAddress.port + " /pinned?x=1");
  } finally {
    await proxy.close();
    await new Promise((resolve) => fixture.close(resolve));
  }
});


test("the proxy rejects mutating HTTP methods before DNS or upstream connection", async () => {
  let resolverCalls = 0;
  let upstreamCalls = 0;
  const proxy = await createPinnedEgressProxy({
    resolver: async () => {
      resolverCalls += 1;
      return [{ address: "93.184.216.34", family: 4 }];
    },
    httpRequest: () => {
      upstreamCalls += 1;
      throw new Error("mutating upstream request must not be opened");
    },
  });
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.request({
        host: "127.0.0.1",
        port: Number(new URL(proxy.url).port),
        method: "POST",
        path: "http://example.test/submit",
        headers: { host: "example.test" },
      }, resolve);
      request.once("error", reject);
      request.end("side effect");
    });
    response.resume();
    assert.equal(response.statusCode, 403);
    assert.equal(resolverCalls, 0);
    assert.equal(upstreamCalls, 0);
  } finally {
    await proxy.close();
  }
});


test("the proxy rejects cleartext HTTP protocol upgrades", async () => {
  let resolverCalls = 0;
  const proxy = await createPinnedEgressProxy({
    resolver: async () => {
      resolverCalls += 1;
      return [{ address: "93.184.216.34", family: 4 }];
    },
  });
  try {
    const response = await new Promise((resolve, reject) => {
      const request = http.request({
        host: "127.0.0.1",
        port: Number(new URL(proxy.url).port),
        method: "GET",
        path: "http://example.test/",
        headers: {
          host: "example.test",
          connection: "Upgrade",
          upgrade: "websocket",
        },
      }, resolve);
      request.once("error", reject);
      request.end();
    });
    response.resume();
    assert.equal(response.statusCode, 403);
    assert.equal(resolverCalls, 0);
  } finally {
    await proxy.close();
  }
});


test("closing the proxy destroys active CONNECT client and upstream sockets", async () => {
  let upstream;
  const proxy = await createPinnedEgressProxy({
    resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: () => {
      upstream = new PassThrough();
      queueMicrotask(() => upstream.emit("connect"));
      return upstream;
    },
  });
  const client = net.connect(Number(new URL(proxy.url).port), "127.0.0.1");
  try {
    await once(client, "connect");
    client.write("CONNECT tunnel.example.test:443 HTTP/1.1\r\nHost: tunnel.example.test:443\r\n\r\n");
    const [chunk] = await once(client, "data");
    assert.match(chunk.toString(), /^HTTP\/1\.1 200 Connection Established/);
    assert.ok(upstream);
    const clientClosed = once(client, "close");
    await proxy.close();
    await clientClosed;
    assert.equal(upstream.destroyed, true);
  } finally {
    client.destroy();
    await proxy.close();
  }
});


test("CONNECT cancellation during DNS resolution never opens a late upstream socket", { timeout: 10_000 }, async () => {
  for (const closeProxy of [false, true]) {
    let releaseDns;
    let markDnsStarted;
    let connectCalls = 0;
    let markClientDisconnected;
    const clientDisconnected = new Promise((resolve) => { markClientDisconnected = resolve; });
    const dnsStarted = new Promise((resolve) => { markDnsStarted = resolve; });
    const pendingDns = new Promise((resolve) => { releaseDns = resolve; });
    const proxy = await createPinnedEgressProxy({
      resolver: async () => {
        markDnsStarted();
        return pendingDns;
      },
      onClientDisconnect: markClientDisconnected,
      connect: () => {
        connectCalls += 1;
        throw new Error("late upstream connection must not be opened");
      },
    });
    const client = net.connect(Number(new URL(proxy.url).port), "127.0.0.1");
    await once(client, "connect");
    client.write("CONNECT cancel.example.test:443 HTTP/1.1\r\nHost: cancel.example.test:443\r\n\r\n");
    await dnsStarted;

    let closePromise;
    if (closeProxy) {
      // Ignore the expected ECONNRESET/error event and wait for the actual
      // close event. events.once(socket, "close") rejects when "error" fires.
      const clientClosed = new Promise((resolve) => client.once("close", resolve));
      // Start shutdown, but do not await it while the deliberately pending
      // DNS promise is unresolved: server.close may wait for this handler.
      closePromise = proxy.close();
      await clientClosed;
    } else {
      const clientClosed = new Promise((resolve) => client.once("close", resolve));
      // destroy() performs a graceful half-close here; reset the TCP connection
      // to model an abrupt client disconnect and trigger the server close path.
      client.on("error", () => {});
      client.resetAndDestroy();
      await clientClosed;
    }

    // Wait for the proxy-side close handler, not merely the client-side
    // close event, before resolving the deliberately pending DNS lookup.
    await clientDisconnected;
    releaseDns([{ address: "93.184.216.34", family: 4 }]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(connectCalls, 0, closeProxy ? "proxy shutdown" : "client cancellation");
    if (closeProxy) await closePromise;
    else await proxy.close();
  }
});


test("HTTP cancellation during DNS resolution never opens a late upstream request", async () => {
  let releaseDns;
  let markDnsStarted;
  let upstreamRequestCalls = 0;
  const dnsStarted = new Promise((resolve) => { markDnsStarted = resolve; });
  const pendingDns = new Promise((resolve) => { releaseDns = resolve; });
  const proxy = await createPinnedEgressProxy({
    resolver: async () => {
      markDnsStarted();
      return pendingDns;
    },
    httpRequest: () => {
      upstreamRequestCalls += 1;
      throw new Error("late HTTP upstream request must not be opened");
    },
  });
  const request = http.request({
    host: "127.0.0.1",
    port: Number(new URL(proxy.url).port),
    method: "GET",
    path: "http://cancel-http.example.test/resource",
    headers: { host: "cancel-http.example.test" },
  });
  request.on("error", () => {});
  request.end();
  await dnsStarted;

  // events.once rejects on the request's expected ECONNRESET error;
  // wait directly for close so cancellation is asserted rather than rethrown.
  const requestClosed = new Promise((resolve) => request.once("close", resolve));
  request.destroy();
  await requestClosed;
  // Allow the proxy-side socket-close event to run before DNS completes.
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseDns([{ address: "93.184.216.34", family: 4 }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(upstreamRequestCalls, 0);
  await proxy.close();
});


test("HTTP client disconnect closes an already-open upstream response", { timeout: 5_000 }, async () => {
  let markUpstreamStarted;
  let markUpstreamClosed;
  const upstreamStarted = new Promise((resolve) => { markUpstreamStarted = resolve; });
  const upstreamClosed = new Promise((resolve) => { markUpstreamClosed = resolve; });
  let upstreamResponse;
  let proxy;
  let client;

  try {
    proxy = await createPinnedEgressProxy({
      allowLoopbackForTests: true,
      httpRequest: (_options, onResponse) => {
        const upstreamRequest = new PassThrough();
        upstreamRequest.setTimeout = () => upstreamRequest;
        upstreamResponse = new PassThrough();
        upstreamResponse.statusCode = 200;
        upstreamResponse.headers = { "content-type": "text/plain" };
        upstreamResponse.once("close", markUpstreamClosed);
        // Keep the upstream response open until the downstream client leaves.
        queueMicrotask(() => {
          onResponse(upstreamResponse);
          markUpstreamStarted();
        });
        return upstreamRequest;
      },
    });

    client = http.request({
      host: "127.0.0.1",
      port: Number(new URL(proxy.url).port),
      method: "GET",
      path: "http://127.0.0.1:8080/hold",
      headers: { host: "127.0.0.1:8080" },
    });
    client.on("error", () => {});
    client.end();

    await upstreamStarted;
    client.destroy();
    await upstreamClosed;
    assert.equal(upstreamResponse.destroyed, true);
  } finally {
    client?.destroy();
    upstreamResponse?.destroy();
    if (proxy) await proxy.close();
  }
});
