import { test, expect } from "@playwright/test";

test("NEXUS starts independently without BIGFISH authentication or API calls", async ({ page }) => {
  const externalRequests = [];
  page.on("request", request => {
    if (/authcore|bigfish-api/i.test(request.url())) externalRequests.push(request.url());
  });
  await page.goto("/nexus.html");
  await expect(page.getByText("LOCAL MODE · NO ACCOUNT REQUIRED")).toBeVisible();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await expect(page.getByText(/Continue to secure sign-in|Sign in with AUTHCORE/i)).toHaveCount(0);
  expect(externalRequests).toEqual([]);
});

test("local files survive reload through IndexedDB", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).click();
  page.once("dialog", dialog => dialog.accept("persist-check.js"));
  await page.getByRole("button", { name: "New file" }).click();
  await expect(page.getByRole("button", { name: "persist-check.js" })).toBeVisible();
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).click();
  await expect(page.getByRole("button", { name: "persist-check.js" })).toBeVisible();
});

test("Code Studio runs JavaScript in the browser worker", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).click();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".nx-output")).toContainText("Hello from NEXUS!", { timeout: 10000 });
});

test("desktop wallpaper preference persists after reload", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "violet", exact: true }).click();
  await expect(page.locator(".nexus-pc")).toHaveClass(/nexus-wallpaper-violet/);
  await page.waitForTimeout(500);
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await expect(page.locator(".nexus-pc")).toHaveClass(/nexus-wallpaper-violet/);
});

test("Code Studio worker cannot access network or the local workspace database", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).click();
  await page.getByRole("textbox", { name: "Code editor" }).fill('console.log(typeof fetch, typeof indexedDB, typeof caches, typeof BroadcastChannel, typeof importScripts);');
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".nx-output")).toContainText("undefined undefined undefined undefined undefined", { timeout: 10000 });
});

test("Code Studio stops an infinite loop after its execution time limit", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).click();
  await page.getByRole("textbox", { name: "Code editor" }).fill("while (true) {}");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".nx-output")).toContainText("Execution timed out after 3 seconds.", { timeout: 7000 });
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeEnabled();
});
