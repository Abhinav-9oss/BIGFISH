import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./test",
  testMatch: ["nexus-browser.spec.mjs", "nexus-standalone.spec.mjs"],
  timeout: 20000,
  expect: { timeout: 15000 },
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:5173",
    browserName: "chromium",
    headless: true,
  },
  webServer: {
    command: "npm run dev --workspace @bigfish/web -- --host 127.0.0.1",
    url: "http://127.0.0.1:5173/test/nexus-browser-harness.html",
    reuseExistingServer: !process.env.CI,
    timeout: 30000,
  },
});
