import { test, expect } from "@playwright/test";

const runtimeStatus = {
  workspaceId: "workspace-a",
  runtimes: {
    browserJavaScript: { status: "available", scope: "current_browser_tab", capabilities: ["javascript"] },
    cloudLinux: { status: "not_configured", capabilities: [], reason: "Not configured in browser test." },
    deviceRuntime: { status: "not_connected", capabilities: [], reason: "Not connected in browser test." },
  },
  updatedAt: new Date().toISOString(),
};

test.beforeEach(async ({ page }) => {
  await page.route("**/mock-api/v1/runtime/status", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(runtimeStatus),
  }));
  let cloudSettings = { wallpaper: "aurora" };
  await page.route("**/mock-api/v1/nexus/settings", async route => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(cloudSettings) });
      return;
    }
    if (route.request().method() === "PUT") {
      cloudSettings = route.request().postDataJSON();
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ saved: true, ...cloudSettings }) });
      return;
    }
    await route.fulfill({ status: 405, body: "Method not allowed" });
  });
  await page.route("**/mock-api/v1/nexus/executions", async route => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ quota: { runsUsed24Hours: 0, runsLimit24Hours: 30, concurrentRuns: 0, concurrentLimit: 1, timeoutMs: 3000 }, recent: [] }) });
      return;
    }
    const body = route.request().postDataJSON();
    await route.fulfill({
      status: body.action === "start" ? 202 : 200,
      contentType: "application/json",
      body: JSON.stringify({ accepted: true, executionId: body.executionId, status: body.action }),
    });
  });
  await page.route("**/mock-api/v1/nexus/files", async route => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ files: [{ path: "notes.md", content: "# Cloud note\nStored online." }] }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ saved: true, fileCount: 1 }) });
  });
  await page.goto("/test/nexus-desktop-harness.html");
  await expect(page.getByLabel("NEXUS cloud desktop")).toBeVisible();
});

test("shows the desktop, app icons, taskbar, and live clock", async ({ page }) => {
  await expect(page.getByRole("button", { name: "Open Code Studio" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Cloud Files" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start" })).toBeVisible();
  await expect(page.locator(".nexus-taskbar-clock b")).toHaveText(/\d{1,2}:\d{2}/);
  await expect(page.locator(".nexus-desktop-cloud")).toContainText("BIGFISH cloud workspace");
});

test("opens Code Studio and supports minimize, restore, maximize, and close", async ({ page }) => {
  await page.getByRole("button", { name: "Open Code Studio" }).click();
  const window = page.getByRole("dialog", { name: "Code Studio window" });
  await expect(window).toBeVisible();
  await expect(page.getByLabel("Code editor")).toBeVisible();

  await page.getByRole("button", { name: "Minimize Code Studio" }).click();
  await expect(window).toHaveCount(0);
  await page.getByRole("button", { name: "Switch to Code Studio" }).click();
  await expect(window).toBeVisible();

  await page.getByRole("button", { name: "Maximize Code Studio" }).click();
  await expect(window).toHaveClass(/is-maximized/);
  await page.getByRole("button", { name: "Restore Code Studio" }).click();
  await expect(window).not.toHaveClass(/is-maximized/);
  await page.getByRole("button", { name: "Close Code Studio" }).click();
  await expect(window).toHaveCount(0);
});

test("app windows can be moved by dragging the title bar", async ({ page }) => {
  await page.getByRole("button", { name: "Open System Info" }).click();
  const window = page.getByRole("dialog", { name: "System Info window" });
  await expect(window).toBeVisible();
  const before = await window.boundingBox();
  const titlebar = window.locator(".nexus-window-titlebar");
  const box = await titlebar.boundingBox();
  if (!before || !box) throw new Error("System Info window did not have a measurable position.");
  await page.mouse.move(box.x + 120, box.y + 18);
  await page.mouse.down();
  await page.mouse.move(box.x + 205, box.y + 85, { steps: 6 });
  await page.mouse.up();
  const after = await window.boundingBox();
  if (!after) throw new Error("System Info window disappeared after dragging.");
  expect(after.x).toBeGreaterThan(before.x + 35);
  expect(after.y).toBeGreaterThan(before.y + 35);
});

test("Start menu search filters and launches Settings", async ({ page }) => {
  await page.getByRole("button", { name: "Start" }).click();
  await page.getByLabel("Search apps").fill("settings");
  const result = page.locator(".nexus-start-apps button").filter({ hasText: "Settings" });
  await expect(result).toHaveCount(1);
  await result.click();
  await expect(page.getByRole("dialog", { name: "Settings window" })).toBeVisible();
});

test("Settings syncs the desktop wallpaper across browser sessions", async ({ page }) => {
  await page.getByRole("button", { name: "Open Settings" }).click();
  const violet = page.locator(".nexus-wallpaper-options button").filter({ hasText: "Violet" });
  await violet.click();
  await expect(page.getByLabel("NEXUS cloud desktop")).toHaveClass(/nexus-wallpaper-violet/);
  await expect(violet).toHaveClass(/selected/);
  await expect(page.locator(".nexus-settings-note")).toContainText("Wallpaper synced to your BIGFISH account");

  await page.reload();
  await expect(page.getByLabel("NEXUS cloud desktop")).toHaveClass(/nexus-wallpaper-violet/);
  await page.getByRole("button", { name: "Open Settings" }).click();
  await expect(page.locator(".nexus-wallpaper-options button").filter({ hasText: "Violet" })).toHaveClass(/selected/);
});

test("desktop window layout is restored from the authenticated cloud settings", async ({ page }) => {
  await expect(page.getByLabel("NEXUS cloud desktop")).toHaveAttribute("data-cloud-status", "synced");
  const savedState = page.waitForResponse(response => {
    const request = response.request();
    if (!request.url().includes("/v1/nexus/settings") || request.method() !== "PUT") return false;
    try {
      return request.postDataJSON().desktopState?.windows?.some(window => window.id === "code") === true;
    } catch {
      return false;
    }
  });
  await page.getByRole("button", { name: "Open Code Studio" }).click();
  await expect(page.getByRole("dialog", { name: "Code Studio window" })).toBeVisible();
  await savedState;
  await page.reload();
  await expect(page.getByRole("dialog", { name: "Code Studio window" })).toBeVisible();
});

test("Cloud Files displays files returned by the authenticated cloud API", async ({ page }) => {
  await page.getByRole("button", { name: "Open Cloud Files" }).click();
  const window = page.getByRole("dialog", { name: "Cloud Files window" });
  await expect(window).toBeVisible();
  await expect(window).toContainText("notes.md");
  await expect(window).toContainText("Cloud storage");
});

test("Cloud Files creates a folder and syncs it to the authenticated workspace", async ({ page }) => {
  let savedFiles = null;
  await page.route("**/mock-api/v1/nexus/files", async route => {
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ files: [{ path: "notes.md", content: "# Notes" }] }) });
      return;
    }
    savedFiles = route.request().postDataJSON().files;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ saved: true, fileCount: savedFiles.length }) });
  });
  await page.getByRole("button", { name: "Open Cloud Files" }).click();
  await page.getByRole("button", { name: "New folder" }).click();
  await page.getByLabel("New folder name").fill("Projects");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.locator(".nexus-cloud-file").filter({ hasText: "Projects/" })).toBeVisible();
  expect(savedFiles).toContainEqual({ path: "Projects/.keep", content: "" });
});


test("App Library installs and removes optional apps with cloud session sync", async ({ page }) => {
  const saved = page.waitForRequest(request => {
    if (!request.url().includes("/mock-api/v1/nexus/settings") || request.method() !== "PUT") return false;
    try { return request.postDataJSON().desktopState?.installedApps?.includes("notifications") === true; } catch { return false; }
  });
  await page.getByRole("button", { name: "Open App Library" }).click();
  const notifications = page.locator(".nexus-library-item").filter({ hasText: "Notifications" });
  await notifications.getByRole("button", { name: "Install" }).click();
  await saved;
  await page.reload();
  await expect(page.getByRole("button", { name: "Open Notifications" })).toBeVisible();

  await page.getByRole("button", { name: "Open App Library" }).click();
  await page.locator(".nexus-library-item").filter({ hasText: "Notifications" }).getByRole("button", { name: "Remove" }).click();
  await expect(page.getByRole("button", { name: "Open Notifications" })).toHaveCount(0);
});

test("Browser app rejects unsafe schemes and accepts normal web addresses", async ({ page }) => {
  await page.getByRole("button", { name: "Open Browser" }).click();
  await page.getByLabel("Web address").fill("javascript:alert(1)");
  await page.getByRole("button", { name: "Go" }).click();
  await expect(page.getByRole("alert")).toContainText("Only HTTP and HTTPS");
  await page.getByLabel("Web address").fill("example.com");
  await page.getByRole("button", { name: "Go" }).click();
  await expect(page.getByTitle("NEXUS protected browser view")).toHaveAttribute("src", "https://example.com/");
});

test("Settings can export workspace data and require typed confirmation before deletion", async ({ page }) => {
  await page.route("**/mock-api/v1/nexus/export", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ schemaVersion: 1, files: [] }),
  }));
  let deletionRequested = false;
  await page.route("**/mock-api/v1/nexus/workspace", async route => {
    deletionRequested = route.request().method() === "DELETE";
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ deleted: true }) });
  });
  await page.getByRole("button", { name: "Open Settings" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export workspace" }).click();
  await download;
  page.once("dialog", dialog => dialog.accept("DELETE"));
  await page.getByRole("button", { name: "Delete NEXUS data" }).click();
  await expect.poll(() => deletionRequested).toBe(true);
});


test("Code Studio reserves and records a bounded browser execution", async ({ page }) => {
  const events = [];
  await page.route("**/mock-api/v1/nexus/files", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ files: [{ path: "hello.js", content: 'console.log("Hello from BIGFISH NEXUS!");' }] }),
  }));
  await page.route("**/mock-api/v1/nexus/executions", async route => {
    const body = route.request().postDataJSON();
    events.push(body.action);
    await route.fulfill({ status: body.action === "start" ? 202 : 200, contentType: "application/json", body: JSON.stringify({ accepted: true, executionId: body.executionId }) });
  });
  await page.getByRole("button", { name: "Open Code Studio" }).click();
  await page.getByRole("button", { name: "Run" }).click();
  await expect(page.locator(".nexus-output")).toContainText("Hello from BIGFISH NEXUS!");
  await expect.poll(() => events).toContain("completed");
});

test("Runtime Manager displays execution quotas and the real cloud Linux status", async ({ page }) => {
  await page.getByRole("button", { name: "Open App Library" }).click();
  await page.locator(".nexus-library-item").filter({ hasText: "Runtime Manager" }).getByRole("button", { name: "Install" }).click();
  await page.getByRole("button", { name: "Open Runtime Manager" }).click();
  await expect(page.locator(".nexus-runtime-app")).toContainText("30 runs in the last 24 hours");
  await expect(page.locator(".nexus-runtime-app")).toContainText("not_configured");
});


test("Settings restores files and desktop preferences from a workspace backup", async ({ page }) => {
  page.once("dialog", dialog => dialog.accept());
  const backup = {
    schemaVersion: 1,
    files: [{ path: "restored.md", content: "# Restored from backup" }],
    settings: {
      wallpaper: "violet",
      desktopState: { windows: [], activeWindow: null, installedApps: ["code", "files", "settings", "system", "browser", "appstore"] },
    },
  };
  await page.getByRole("button", { name: "Open Settings" }).click();
  await page.locator(".nexus-restore-button input").setInputFiles({
    name: "nexus-workspace-export.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await expect(page.getByLabel("NEXUS cloud desktop")).toHaveClass(/nexus-wallpaper-violet/);
});


test("Code Studio keeps working in a preview before the cloud quota API is deployed", async ({ page }) => {
  await page.route("**/mock-api/v1/nexus/files", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ files: [{ path: "hello.js", content: 'console.log("Preview fallback works");' }] }),
  }));
  await page.route("**/mock-api/v1/nexus/executions", route => route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "NOT_FOUND" }) }));
  await page.getByRole("button", { name: "Open Code Studio" }).click();
  await page.getByRole("button", { name: "Run" }).click();
  await expect(page.locator(".nexus-output")).toContainText("local 30-runs/day safety limit");
  await expect(page.locator(".nexus-output")).toContainText("Preview fallback works");
});
