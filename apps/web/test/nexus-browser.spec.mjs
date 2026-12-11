import { test, expect } from "@playwright/test";

const runtimeStatus = (workspaceId) => ({
  workspaceId,
  runtimes: {
    browserJavaScript: { status: "available", scope: "current_browser_tab", capabilities: ["javascript"] },
    cloudLinux: { status: "not_configured", capabilities: [], reason: "Not configured in browser test." },
    deviceRuntime: { status: "not_connected", capabilities: [], reason: "Not connected in browser test." },
  },
  updatedAt: new Date().toISOString(),
});

test.beforeEach(async ({ page }) => {
  await page.route("**/mock-api/v1/runtime/status", async (route) => {
    const authorization = route.request().headers().authorization;
    const workspaceId = authorization === "Bearer user-b" ? "workspace-b" : "workspace-a";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(runtimeStatus(workspaceId)),
    });
  });
  const cloudFiles = new Map();
  await page.route("**/mock-api/v1/nexus/files", async (route) => {
    const authorization = route.request().headers().authorization;
    const userId = authorization === "Bearer user-b" ? "user-b" : "user-a";
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ files: cloudFiles.get(userId) ?? [] }),
      });
      return;
    }
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      cloudFiles.set(userId, body.files ?? []);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ saved: true, fileCount: (body.files ?? []).length }),
      });
      return;
    }
    await route.fulfill({ status: 405, body: "Method not allowed" });
  });
  await page.goto("/test/nexus-browser-harness.html");
  await expect(page.getByLabel("Code editor")).toBeEnabled();
});

test("serves the isolated worker with a network-blocking CSP", async ({ page }) => {
  const response = await page.request.get("/nexus-worker.js");
  expect(response.ok()).toBeTruthy();
  const policy = response.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("script-src 'unsafe-eval'");
  expect(policy).toContain("connect-src 'none'");
  expect(policy).toContain("worker-src 'none'");
});

test("runs the starter JavaScript program in the browser sandbox", async ({ page }) => {
  await page.getByRole("button", { name: "Run" }).click();
  const output = page.locator(".nexus-output");
  await expect(output).toContainText("Hello from BIGFISH NEXUS!");
  await expect(output).toContainText("Execution completed.");
});

test("console.error is displayed without stopping later statements", async ({ page }) => {
  await page.getByLabel("Code editor").fill('console.error("expected console error"); console.log("after console error");');
  await page.getByRole("button", { name: "Run" }).click();
  const output = page.locator(".nexus-output");
  await expect(output).toContainText("expected console error");
  await expect(output).toContainText("after console error");
  await expect(output).toContainText("Execution completed.");
});

test("reports fatal JavaScript errors and releases the Run control", async ({ page }) => {
  await page.getByLabel("Code editor").fill('throw new Error("expected fatal error");');
  await page.getByRole("button", { name: "Run" }).click();
  await expect(page.locator(".nexus-output")).toContainText("expected fatal error");
  await expect(page.getByRole("button", { name: "Run" })).toBeEnabled();
});

test("blocks outbound network requests from user code", async ({ page }) => {
  await page.getByLabel("Code editor").fill('try { await fetch("https://example.com", { mode: "no-cors" }); console.log("NETWORK_ALLOWED"); } catch { console.log("NETWORK_BLOCKED"); }');
  await page.getByRole("button", { name: "Run" }).click();
  const output = page.locator(".nexus-output");
  await expect(output).toContainText("NETWORK_BLOCKED");
  await expect(output).not.toContainText("NETWORK_ALLOWED");
});

test("manual stop terminates a non-finishing worker", async ({ page }) => {
  await page.getByLabel("Code editor").fill("while (true) {}");
  await page.getByRole("button", { name: "Run" }).click();
  await page.locator(".nexus-stop").click();
  await expect(page.locator(".nexus-output")).toContainText("Execution stopped.");
  await expect(page.getByRole("button", { name: "Run" })).toBeEnabled();
});

test("enforces the three-second execution deadline", async ({ page }) => {
  await page.getByLabel("Code editor").fill("await new Promise(() => {});");
  await page.getByRole("button", { name: "Run" }).click();
  await expect(page.locator(".nexus-output")).toContainText("Execution timed out after 3 seconds.", { timeout: 8000 });
  await expect(page.getByRole("button", { name: "Run" })).toBeEnabled();
});

test("preserves older browser files for one-time cloud migration", async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem("bigfish.nexus.workspace.v1.workspace-a", JSON.stringify([
      { path: "hello.js", content: 'console.log("legacy browser file");' },
    ]));
  });
  await page.reload();
  const editor = page.getByLabel("Code editor");
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveValue(/legacy browser file/);
  await expect(page.locator(".nexus-output")).toContainText("Older browser-saved files were found.");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".nexus-output")).toContainText("Workspace saved to BIGFISH cloud storage.");
});

test("syncs workspace files to cloud storage and isolates authenticated users", async ({ page }) => {
  const editor = page.getByLabel("Code editor");
  await editor.fill('console.log("private workspace A");');
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".nexus-output")).toContainText("Workspace saved to BIGFISH cloud storage.");

  await page.evaluate(() => window.setNexusTestToken?.("user-b"));
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveValue(/Hello from BIGFISH NEXUS!/);

  await page.evaluate(() => window.setNexusTestToken?.("user-a"));
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveValue(/private workspace A/);
});
