import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { chromium } from "playwright";
import { createPinnedEgressProxy } from "./egress-proxy.mjs";

test("Chromium routes navigation redirects and subresources through the pinned proxy", {
  skip: !existsSync(chromium.executablePath()) && "Playwright Chromium is not installed",
  timeout: 30_000,
}, async () => {
  const proxiedPaths = [];
  const fixture = http.createServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/page", "cache-control": "no-store" });
      response.end();
      return;
    }
    if (request.url === "/page") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      response.end('<!doctype html><html><body><img src="/asset.svg"><p id="ready">loaded</p></body></html>');
      return;
    }
    if (request.url === "/asset.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" /></svg>');
      return;
    }
    response.writeHead(404);
    response.end("not found");
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const fixtureAddress = fixture.address();
  assert.ok(fixtureAddress && typeof fixtureAddress === "object");

  const proxy = await createPinnedEgressProxy({
    allowLoopbackForTests: true,
    httpRequest: (options, callback) => {
      proxiedPaths.push(options.path);
      return http.request(options, callback);
    },
  });
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      proxy: { server: proxy.url, bypass: "<-loopback>" },
      args: ["--disable-dev-shm-usage"],
    });
    const page = await browser.newPage();
    const response = await page.goto("http://127.0.0.1:" + fixtureAddress.port + "/redirect", {
      waitUntil: "networkidle",
      timeout: 15_000,
    });
    assert.equal(response?.status(), 200);
    assert.equal(await page.locator("#ready").textContent(), "loaded");
    assert.deepEqual(
      proxiedPaths.filter((path) => ["/redirect", "/page", "/asset.svg"].includes(path)).sort(),
      ["/asset.svg", "/page", "/redirect"],
    );
  } finally {
    await browser?.close();
    await proxy.close();
    await new Promise((resolve) => fixture.close(resolve));
  }
});


test("Chromium fails closed instead of bypassing an unavailable proxy for loopback URLs", {
  skip: !existsSync(chromium.executablePath()) && "Playwright Chromium is not installed",
  timeout: 30_000,
}, async () => {
  let directRequests = 0;
  const fixture = http.createServer((_request, response) => {
    directRequests += 1;
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("direct connection unexpectedly succeeded");
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const fixtureAddress = fixture.address();
  assert.ok(fixtureAddress && typeof fixtureAddress === "object");

  const proxy = await createPinnedEgressProxy({ allowLoopbackForTests: true });
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      proxy: { server: proxy.url, bypass: "<-loopback>" },
      args: ["--disable-dev-shm-usage"],
    });
    // Simulate the egress proxy crashing after Chromium starts. The browser
    // must not silently connect directly to a loopback destination.
    await proxy.close();
    const page = await browser.newPage();
    await assert.rejects(page.goto("http://127.0.0.1:" + fixtureAddress.port + "/", {
      waitUntil: "domcontentloaded",
      timeout: 10_000,
    }));
    assert.equal(directRequests, 0, "browser bypassed the unavailable egress proxy");
  } finally {
    await browser?.close();
    await proxy.close();
    await new Promise((resolve) => fixture.close(resolve));
  }
});
