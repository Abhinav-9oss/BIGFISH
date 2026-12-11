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
  await page.waitForResponse(response => response.url().includes("/v1/nexus/settings") && response.request().method() === "GET");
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
