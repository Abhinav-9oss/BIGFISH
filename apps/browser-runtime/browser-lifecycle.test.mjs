import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { watchBrowserConnection } from "./browser-lifecycle.mjs";

class FakeBrowser extends EventEmitter {
  connected = true;
  isConnected() { return this.connected; }
}

test("browser disconnect is reported once and triggers session invalidation", async () => {
  const browser = new FakeBrowser();
  let invalidations = 0;
  let finish;
  const invalidated = new Promise((resolve) => { finish = resolve; });
  const lifecycle = watchBrowserConnection(browser, async () => {
    invalidations += 1;
    finish();
  });

  assert.equal(lifecycle.isConnected(), true);
  browser.connected = false;
  browser.emit("disconnected");
  await invalidated;
  browser.emit("disconnected");

  assert.equal(lifecycle.isConnected(), false);
  assert.equal(invalidations, 1);
  lifecycle.dispose();
});

test("already-disconnected browser starts unavailable without invoking cleanup", () => {
  const browser = new FakeBrowser();
  browser.connected = false;
  let invalidations = 0;
  const lifecycle = watchBrowserConnection(browser, async () => { invalidations += 1; });

  assert.equal(lifecycle.isConnected(), false);
  assert.equal(invalidations, 0);
  lifecycle.dispose();
});
