import { chromium } from "playwright";
import { connectCloudflareBrowserRun } from "./cloudflare-browser-run.mjs";

let connection;
let context;
let passed = false;

try {
  connection = await connectCloudflareBrowserRun({ chromium, env: process.env });
  context = await connection.browser.newContext({
    acceptDownloads: false,
    serviceWorkers: "block",
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  const response = await page.goto("https://example.com", {
    waitUntil: "domcontentloaded",
    timeout: 15_000,
  });
  const title = await page.title();
  if (!response || !response.ok() || title !== "Example Domain") {
    throw new Error("The hosted browser did not complete the Example Domain navigation check.");
  }
  const screenshot = await page.screenshot({ type: "png", timeout: 5_000 });
  console.log(JSON.stringify({
    provider: "cloudflare-browser-run",
    connected: true,
    navigationStatus: response.status(),
    pageTitle: title,
    screenshotBytes: screenshot.byteLength,
  }));
  passed = true;
} catch (error) {
  console.error("BROWSER_PROVIDER_SMOKE_FAILED", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
} finally {
  await context?.close().catch(() => {});
  if (connection) {
    try {
      await connection.close();
      console.log("BROWSER_PROVIDER_SESSION_CLEANUP=success");
    } catch {
      console.error("BROWSER_PROVIDER_SESSION_CLEANUP=failed");
      process.exitCode = 1;
    }
  }
}

if (!passed) process.exitCode = 1;
