import { test, expect } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("NEXUS starts independently without BIGFISH authentication or API calls", async ({ page }) => {
  const externalRequests = [];
  page.on("request", request => {
    if (/authcore|bigfish-api/i.test(request.url())) externalRequests.push(request.url());
  });
  await page.goto("/nexus.html");
  await expect(page.getByText("100% LOCAL WORKSPACE · NO CLOUD BROWSER")).toBeVisible();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await expect(page.getByText(/Continue to secure sign-in|Sign in with AUTHCORE/i)).toHaveCount(0);
  expect(externalRequests).toEqual([]);
});

test("NEXUS Browser runs locally without a remote browser service", async ({ page }) => {
  await page.route("https://www.youtube.com/**", route => route.fulfill({
    status: 200,
    contentType: "text/html",
    body: "<!doctype html><title>Local iframe fixture</title><p>Embedded fixture</p>",
  }));
  await page.goto("/nexus.html");
  await expect(page.getByText("100% LOCAL WORKSPACE · NO CLOUD BROWSER")).toBeVisible();
  await page.getByRole("button", { name: "NEXUS Browser" }).first().click();
  const frame = page.getByTitle("NEXUS local web browser");
  await expect(frame).toHaveAttribute("src", "about:blank");
  await page.getByRole("textbox", { name: "Website address" }).fill("http://example.com");
  await page.getByRole("button", { name: "Go" }).click();
  await expect(page.getByRole("alert")).toContainText("HTTPS");
  await expect(frame).toHaveAttribute("src", "about:blank");
  await page.getByRole("button", { name: "YouTube" }).click();
  await expect(frame).toHaveAttribute("src", "https://www.youtube.com/");
  await expect(frame).toHaveAttribute("sandbox", "allow-forms allow-scripts allow-popups allow-popups-to-escape-sandbox");
  expect(await frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
  await expect(page.getByText(/no cloud computer|no paid browser service/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /Open tab/ })).toBeVisible();
});


test("NEXUS Knowledge is searchable and available offline", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("100% LOCAL WORKSPACE · NO CLOUD BROWSER")).toBeVisible();
  await page.getByRole("button", { name: "NEXUS Knowledge" }).first().click();
  await expect(page.getByRole("heading", { name: "NEXUS Knowledge" })).toBeVisible();
  await page.getByRole("textbox", { name: "Search NEXUS knowledge" }).fill("IndexedDB");
  await expect(page.getByRole("heading", { name: "Understand local storage" })).toBeVisible();
  await expect(page.getByText(/curated offline knowledge pack/i)).toBeVisible();
});

test("local files survive reload through IndexedDB", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  page.once("dialog", dialog => dialog.accept("persist-check.js"));
  await page.getByRole("button", { name: "New file" }).click();
  await expect(page.getByRole("button", { name: "persist-check.js" })).toBeVisible();
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  await expect(page.getByRole("button", { name: "persist-check.js" })).toBeVisible();
});

test("Code Studio runs JavaScript in an opaque-origin sandbox", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".nx-output")).toContainText("Hello from NEXUS!", { timeout: 10000 });
});

test("desktop wallpaper preference persists after reload", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).first().click();
  await page.getByRole("button", { name: "violet", exact: true }).click();
  await expect(page.locator(".nexus-pc")).toHaveClass(/nx-wallpaper-violet/);
  await page.waitForTimeout(500);
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await expect(page.locator(".nexus-pc")).toHaveClass(/nx-wallpaper-violet/);
});

test("user code cannot reach the NEXUS IndexedDB database through global or inherited APIs", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  const attack = `let factory;
for (let current = globalThis; current; current = Object.getPrototypeOf(current)) {
  const descriptor = Object.getOwnPropertyDescriptor(current, "indexedDB");
  if (descriptor) {
    try { factory = descriptor.get ? descriptor.get.call(globalThis) : descriptor.value; } catch {}
  }
}
let result = "BLOCKED";
if (factory) {
  result = await new Promise(resolve => {
    try {
      const request = factory.open("nexus-pc-local");
      request.onsuccess = () => { request.result.close(); resolve("ACCESSIBLE"); };
      request.onerror = () => resolve("BLOCKED");
    } catch { resolve("BLOCKED"); }
  });
}
let network = "BLOCKED";
try { await fetch(location.href); network = "ALLOWED"; } catch {}
console.log("WORKSPACE_STORAGE_" + result);
console.log("SANDBOX_ORIGIN_" + location.origin);
console.log("NETWORK_" + network);`;
  await page.getByRole("textbox", { name: "Code editor" }).fill(attack);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".nx-output")).toContainText("WORKSPACE_STORAGE_BLOCKED", { timeout: 10000 });
  await expect(page.locator(".nx-output")).not.toContainText("WORKSPACE_STORAGE_ACCESSIBLE");
  await expect(page.locator(".nx-output")).toContainText("SANDBOX_ORIGIN_null");
  await expect(page.locator(".nx-output")).toContainText("NETWORK_BLOCKED");
});

test("JavaScript execution cannot spawn detached nested workers", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("textbox", { name: "Code editor" }).fill(`
    console.log("NESTED_WORKER_API_" + typeof Worker);
    console.log("NESTED_SHARED_WORKER_API_" + typeof SharedWorker);
    try {
      new Worker(URL.createObjectURL(new Blob(["while (true) {}"])));
      console.log("NESTED_WORKER_STARTED_UNEXPECTEDLY");
    } catch {
      console.log("NESTED_WORKER_CREATION_BLOCKED");
    }
  `);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const output = page.locator(".nx-output");
  await expect(output).toContainText("NESTED_WORKER_API_undefined", { timeout: 7000 });
  await expect(output).toContainText("NESTED_SHARED_WORKER_API_undefined");
  await expect(output).toContainText("NESTED_WORKER_CREATION_BLOCKED");
  await expect(output).not.toContainText("NESTED_WORKER_STARTED_UNEXPECTEDLY");
});

test("Code Studio stops an infinite loop after its execution time limit", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("textbox", { name: "Code editor" }).fill("while (true) {}");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".nx-output")).toContainText("Execution timed out after 3 seconds.", { timeout: 7000 });
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeEnabled();
});

test("file manager creates, saves, renames, and deletes files", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();

  page.once("dialog", dialog => dialog.accept("lifecycle.js"));
  await page.getByRole("button", { name: "New file" }).click();
  await expect(page.getByRole("button", { name: "lifecycle.js" })).toBeVisible();

  await page.getByRole("textbox", { name: "Code editor" }).fill('console.log("saved lifecycle");');
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Saved locally")).toBeVisible();

  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("combobox", { name: "Choose source file" }).selectOption("lifecycle.js");
  await expect(page.getByRole("textbox", { name: "Code editor" })).toHaveValue('console.log("saved lifecycle");');

  await page.getByRole("button", { name: "File Manager" }).first().click();
  const lifecycleRow = page.locator(".nx-file-row").filter({ hasText: "lifecycle.js" });
  page.once("dialog", dialog => dialog.accept("renamed-lifecycle.js"));
  await lifecycleRow.getByTitle("Rename").click();
  await expect(page.getByRole("button", { name: "renamed-lifecycle.js" })).toBeVisible();

  page.once("dialog", dialog => dialog.accept());
  await page.locator(".nx-file-row").filter({ hasText: "renamed-lifecycle.js" }).getByTitle("Delete").click();
  await expect(page.locator(".nx-file-row").filter({ hasText: "renamed-lifecycle.js" })).toHaveCount(0);
});

test("file manager creates and atomically deletes nested folder contents", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();

  page.once("dialog", dialog => dialog.accept("project-notes"));
  await page.getByRole("button", { name: "New folder" }).click();
  page.once("dialog", dialog => dialog.accept("project-notes/notes.txt"));
  await page.getByRole("button", { name: "New file" }).click();

  await page.getByRole("button", { name: "File Manager" }).first().click();
  const folderRow = page.locator(".nx-file-row").filter({ hasText: /^project-notes\/$/ });
  const nestedFileRow = page.locator(".nx-file-row").filter({ hasText: "project-notes/notes.txt" });
  await expect(folderRow).toBeVisible();
  await expect(nestedFileRow).toBeVisible();

  await nestedFileRow.getByRole("button", { name: "project-notes/notes.txt" }).click();
  const editor = page.getByRole("textbox", { name: "Code editor" });
  await editor.fill("STALE_NESTED_FOLDER_DRAFT");
  await page.getByRole("button", { name: "File Manager" }).first().click();

  page.once("dialog", dialog => dialog.accept());
  await folderRow.getByTitle("Delete folder project-notes").click();
  await expect(folderRow).toHaveCount(0);
  await expect(nestedFileRow).toHaveCount(0);

  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await expect(page.getByRole("combobox", { name: "Choose source file" })).not.toHaveValue("project-notes/notes.txt");
  await expect(editor).not.toHaveValue("STALE_NESTED_FOLDER_DRAFT");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved locally")).toBeVisible();

  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  await expect(page.locator(".nx-file-row").filter({ hasText: "project-notes" })).toHaveCount(0);
});

test("workspace backup exports and restores files", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();

  page.once("dialog", dialog => dialog.accept("backup-kept.js"));
  await page.getByRole("button", { name: "New file" }).click();

  await page.getByRole("button", { name: "Settings" }).first().click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export backup" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("nexus-workspace-backup.json");
  const backupPath = await download.path();
  expect(backupPath).toBeTruthy();
  const backupText = await readFile(backupPath, "utf8");

  await page.getByRole("button", { name: "File Manager" }).last().click();
  page.once("dialog", dialog => dialog.accept("after-backup.js"));
  await page.getByRole("button", { name: "New file" }).click();

  await page.getByRole("button", { name: "Settings" }).last().click();
  await page.locator('input[type="file"][accept="application/json,.json"]').setInputFiles({
    name: "nexus-workspace-backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(backupText),
  });
  await expect(page.getByText("Backup restored locally")).toBeVisible();

  await page.getByRole("button", { name: "File Manager" }).last().click();
  await expect(page.locator(".nx-file-row").filter({ hasText: "backup-kept.js" })).toBeVisible();
  await expect(page.locator(".nx-file-row").filter({ hasText: "after-backup.js" })).toHaveCount(0);
});

test("sandbox message flooding cannot forge control messages or exceed output limits", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("textbox", { name: "Code editor" }).fill(
    'if (typeof self.postMessage === "function") self.postMessage({ type: "done", value: "FORGED_DONE" }); for (let i = 0; i < 500; i++) { console.log("x".repeat(2000)); } console.log("AFTER_FLOOD" + "y".repeat(2000));',
  );
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".nx-output")).toContainText("Execution completed.", { timeout: 7000 });
  const output = await page.locator(".nx-output").innerText();
  expect(output).not.toContain("FORGED_DONE");
  expect(output).not.toContain("AFTER_FLOOD");
  expect(output.split("\n").length).toBeLessThanOrEqual(80);
  expect(output.length).toBeLessThanOrEqual(33000);
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeEnabled();
});

test("standalone desktop fits desktop and Chromebook-sized viewports", async ({ page }) => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1365, height: 768 }]) {
    await page.setViewportSize(viewport);
    await page.goto("/nexus.html");
    await expect(page.getByText("100% LOCAL WORKSPACE · NO CLOUD BROWSER")).toBeVisible();
    const dimensions = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
  }
});




test("an intentionally empty workspace stays empty after reload", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("nexus-pc-local", 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").clear();
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  await expect(page.locator(".nx-file-row")).toHaveCount(0);
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Code Studio window" });
  await dialog.getByRole("button", { name: "Maximize" }).click();
  await page.waitForTimeout(400);
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Code Studio window" })).toHaveClass(/is-max/);
});

test("maximized window state survives reload", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Code Studio window" });
  await dialog.getByRole("button", { name: "Maximize" }).click();
  await expect(dialog).toHaveClass(/is-max/);
  await page.waitForTimeout(400);
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Code Studio window" })).toHaveClass(/is-max/);
});

test("switching editor files preserves unsaved per-file drafts", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  const editor = page.getByRole("textbox", { name: "Code editor" });
  await editor.fill("const unsavedDraft = true;");
  const selector = page.getByRole("combobox", { name: "Choose source file" });
  await selector.selectOption("README.md");
  await selector.selectOption("hello.js");
  await expect(editor).toHaveValue("const unsavedDraft = true;");
});

test("editor cannot save a file larger than the workspace backup limit", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("textbox", { name: "Code editor" }).fill("x".repeat(250001));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".nx-error")).toContainText("250,000 characters");
});

test("file and folder name collisions cannot remove unrelated root files", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  page.once("dialog", dialog => dialog.accept("assets"));
  await page.getByRole("button", { name: "New file" }).click();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  page.once("dialog", dialog => dialog.accept("assets"));
  await page.getByRole("button", { name: "New folder" }).click();
  await expect(page.getByRole("dialog", { name: "File Manager window" }).locator(".nx-error")).toContainText("collisions");
  await expect(page.getByRole("button", { name: "assets" })).toBeVisible();
});


test("desktop settings continue saving after workspace status changes", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).first().click();
  await page.getByRole("button", { name: "violet", exact: true }).click();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  page.once("dialog", dialog => dialog.accept("settings-trigger.js"));
  await page.getByRole("button", { name: "New file" }).click();
  await page.getByRole("button", { name: "Settings" }).first().click();
  await page.getByRole("button", { name: "ocean", exact: true }).click();
  await page.waitForTimeout(400);
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await expect(page.locator(".nexus-pc")).toHaveClass(/nx-wallpaper-ocean/);
});

test("renaming files preserves drafts and a no-op rename keeps the file", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  const editor = page.getByRole("textbox", { name: "Code editor" });
  await editor.fill("const preservedDraft = true;");
  await page.getByRole("combobox", { name: "Choose source file" }).selectOption("README.md");
  await page.getByRole("button", { name: "File Manager" }).first().click();
  let row = page.locator(".nx-file-row").filter({ hasText: "hello.js" });
  page.once("dialog", dialog => dialog.accept("renamed-hello.js"));
  await row.getByTitle("Rename").click();
  row = page.locator(".nx-file-row").filter({ hasText: "renamed-hello.js" });
  page.once("dialog", dialog => dialog.accept("renamed-hello.js"));
  await row.getByTitle("Rename").click();
  await expect(page.getByRole("button", { name: "renamed-hello.js" })).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("combobox", { name: "Choose source file" }).selectOption("renamed-hello.js");
  await expect(editor).toHaveValue("const preservedDraft = true;");
});

test("multi-file import rejects duplicate names before writing either file", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  await page.locator('input[type="file"]:not([accept])').setInputFiles([
    { name: "duplicate.js", mimeType: "text/javascript", buffer: Buffer.from("first") },
    { name: "duplicate.js", mimeType: "text/javascript", buffer: Buffer.from("second") },
  ]);
  await expect(page.locator(".nx-error")).toContainText("duplicated");
  await expect(page.getByRole("button", { name: "duplicate.js" })).toHaveCount(0);
});

test("multi-file import rejects oversized file counts before reading the batch", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();

  await page.locator('input[type="file"]:not([accept])').setInputFiles(
    Array.from({ length: 499 }, (_, index) => ({
      name: `bulk-${index}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from("x"),
    })),
  );
  await expect(page.locator(".nx-error")).toContainText("500 files");
  await expect(page.getByRole("button", { name: "bulk-0.txt" })).toHaveCount(0);
});

test("multi-file import saves every valid file and persists the batch after reload", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();

  await page.locator('input[type="file"]:not([accept])').setInputFiles([
    { name: "batch-one.txt", mimeType: "text/plain", buffer: Buffer.from("first batch file") },
    { name: "batch-two.txt", mimeType: "text/plain", buffer: Buffer.from("second batch file") },
  ]);
  await expect(page.getByRole("button", { name: "batch-one.txt" })).toBeVisible();
  await expect(page.getByRole("button", { name: "batch-two.txt" })).toBeVisible();
  await expect(page.getByText("Imported files into local workspace")).toBeVisible();

  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  await expect(page.getByRole("button", { name: "batch-one.txt" })).toBeVisible();
  await expect(page.getByRole("button", { name: "batch-two.txt" })).toBeVisible();
});

test("multi-file import exceeding the aggregate workspace limit leaves the workspace unchanged", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();

  const files = Array.from({ length: 21 }, (_, index) => ({
    name: `aggregate-limit-${index}.txt`,
    mimeType: "text/plain",
    buffer: Buffer.alloc(250000, 97),
  }));
  await page.locator('input[type="file"]:not([accept])').setInputFiles(files);

  await expect(page.locator(".nx-error")).toContainText("Workspace content cannot exceed 5 MB.");
  for (const file of files) await expect(page.getByRole("button", { name: file.name })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "hello.js" })).toBeVisible();

  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  for (const file of files) await expect(page.getByRole("button", { name: file.name })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "hello.js" })).toBeVisible();
});

test("restoring an empty backup clears the editor and stays empty after reload", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  const editor = page.getByRole("textbox", { name: "Code editor" });
  await editor.fill("stale editor content");
  await page.getByRole("button", { name: "Settings" }).first().click();
  const emptyBackup = Buffer.from(JSON.stringify({
    format: "nexus-local-workspace-v1",
    exportedAt: new Date().toISOString(),
    files: [],
  }));
  await page.locator('input[type="file"][accept="application/json,.json"]').setInputFiles({
    name: "empty-nexus-backup.json",
    mimeType: "application/json",
    buffer: emptyBackup,
  });
  await expect(page.getByText("Backup restored locally")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await expect(page.getByRole("combobox", { name: "Choose source file" })).toHaveValue("");
  await expect(editor).toHaveValue("");
  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  await expect(page.locator(".nx-file-row")).toHaveCount(0);
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await expect(page.getByRole("combobox", { name: "Choose source file" })).toHaveValue("");
  await expect(page.getByRole("textbox", { name: "Code editor" })).toHaveValue("");
});

test("valid workspace backups larger than 5 MB JSON overhead can be restored and re-exported", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).first().click();
  const files = Array.from({ length: 4 }, (_, index) => ({
    path: `control-${index}.txt`,
    content: "\u0000".repeat(250000),
    updatedAt: Date.now(),
  }));
  const backup = Buffer.from(JSON.stringify({
    format: "nexus-local-workspace-v1",
    exportedAt: new Date().toISOString(),
    files,
  }));
  expect(backup.byteLength).toBeGreaterThan(5_000_000);
  const backupInput = page.locator('input[type="file"][accept="application/json,.json"]');
  await backupInput.setInputFiles({
    name: "large-valid-workspace.json",
    mimeType: "application/json",
    buffer: backup,
  });
  await expect(page.getByText("Backup restored locally")).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export backup" }).click();
  const download = await downloadPromise;
  const exportPath = await download.path();
  expect(exportPath).toBeTruthy();
  const exported = await readFile(exportPath);
  expect(exported.byteLength).toBeGreaterThan(5_000_000);
  await backupInput.setInputFiles({
    name: "reimported-nexus-workspace.json",
    mimeType: "application/json",
    buffer: exported,
  });
  await expect(page.getByText("Backup restored locally")).toBeVisible();
});

test("JavaScript execution cannot open the NEXUS IndexedDB workspace", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("textbox", { name: "Code editor" }).fill(`
    let factory;
    try {
      factory = self.indexedDB;
      if (!factory) {
        let proto = Object.getPrototypeOf(self);
        while (proto && !factory) {
          const descriptor = Object.getOwnPropertyDescriptor(proto, "indexedDB");
          if (descriptor && typeof descriptor.get === "function") {
            try { factory = descriptor.get.call(self); } catch {}
          }
          proto = Object.getPrototypeOf(proto);
        }
      }
      if (!factory) {
        console.log("NEXUS_IDB_UNAVAILABLE");
      } else {
        await new Promise(resolve => {
          let settled = false;
          const finish = message => {
            if (settled) return;
            settled = true;
            console.log(message);
            resolve();
          };
          let request;
          try {
            request = factory.open("nexus-pc-local", 999);
            request.onsuccess = () => {
              request.result.close();
              finish("NEXUS_IDB_OPENED_UNEXPECTEDLY");
            };
            request.onerror = () => finish("NEXUS_IDB_DENIED_" + (request.error?.name || "UNKNOWN"));
            setTimeout(() => finish("NEXUS_IDB_BLOCKED"), 1000);
          } catch (error) {
            finish("NEXUS_IDB_DENIED_" + (error?.name || "UNKNOWN"));
          }
        });
      }
    } catch (error) {
      console.log("NEXUS_IDB_DENIED_" + (error?.name || "UNKNOWN"));
    }
  `);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const output = page.locator(".nx-output");
  await expect(output).toContainText(/NEXUS_IDB_(UNAVAILABLE|DENIED_|BLOCKED)/, { timeout: 7000 });
  await expect(output).not.toContainText("NEXUS_IDB_OPENED_UNEXPECTEDLY");
});

test("deployed preview serves isolated CSP headers and executes sandboxed worker code", async ({ page }) => {
  const previewUrl = process.env.NEXUS_PREVIEW_URL;
  test.skip(!previewUrl, "Run this check only after the Pages preview is deployed.");

  const pageResponse = await page.request.get(previewUrl + "/nexus.html");
  expect(pageResponse.ok()).toBeTruthy();
  const pageHeaders = pageResponse.headers();
  const pageCsp = pageHeaders["content-security-policy"] ?? "";
  expect(pageCsp).toContain("script-src 'self'");
  expect(pageCsp).not.toContain("unsafe-eval");
  expect(pageHeaders["x-content-type-options"]).toBe("nosniff");
  expect(pageHeaders["referrer-policy"]).toBe("no-referrer");
  expect(pageHeaders["x-frame-options"]).toBe("DENY");
  expect(pageHeaders["permissions-policy"]).toContain("camera=()");

  expect(pageCsp).toContain("frame-src 'self'");
  expect(pageCsp).toContain("worker-src 'none'");
  const executorResponse = await page.request.get(previewUrl + "/nexus-executor.html");
  expect(executorResponse.ok()).toBeTruthy();
  const executorHeaders = executorResponse.headers();
  const executorCsp = executorHeaders["content-security-policy"] ?? "";
  expect(executorCsp).toContain("sandbox allow-scripts");
  expect(executorCsp).toContain("script-src 'unsafe-inline' 'unsafe-eval'");
  expect(executorCsp).toContain("connect-src 'none'");
  expect(executorCsp).toContain("frame-ancestors 'self'");
  expect(executorCsp).toContain("navigate-to 'none'");
  expect(executorCsp).toContain("worker-src blob:");
  expect(executorHeaders["x-content-type-options"]).toBe("nosniff");

  await page.setViewportSize({ width: 1365, height: 768 });
  await page.goto(previewUrl + "/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("textbox", { name: "Code editor" }).fill(`
    console.log("LIVE_PREVIEW_WORKER_OK");
    console.log("LIVE_PREVIEW_NESTED_WORKER_API_" + typeof Worker);
    try {
      new Worker(URL.createObjectURL(new Blob(["while (true) {}"])));
      console.log("LIVE_PREVIEW_NESTED_WORKER_STARTED_UNEXPECTEDLY");
    } catch {
      console.log("LIVE_PREVIEW_NESTED_WORKER_BLOCKED");
    }
  `);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator(".nx-output")).toContainText("LIVE_PREVIEW_WORKER_OK", { timeout: 10000 });
  await expect(page.locator(".nx-output")).toContainText("LIVE_PREVIEW_NESTED_WORKER_API_undefined");
  await expect(page.locator(".nx-output")).toContainText("LIVE_PREVIEW_NESTED_WORKER_BLOCKED");
  await expect(page.locator(".nx-output")).not.toContainText("LIVE_PREVIEW_NESTED_WORKER_STARTED_UNEXPECTEDLY");
  const dimensions = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.width);
});


test("renaming a file at the full workspace capacity is atomic and persists", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).first().click();

  const files = Array.from({ length: 20 }, (_, index) => ({
    path: `capacity-${index}.txt`,
    content: "x".repeat(250000),
    updatedAt: Date.now(),
  }));
  const backup = Buffer.from(JSON.stringify({
    format: "nexus-local-workspace-v1",
    exportedAt: new Date().toISOString(),
    files,
  }));
  await page.locator('input[type="file"][accept="application/json,.json"]').setInputFiles({
    name: "full-capacity-workspace.json",
    mimeType: "application/json",
    buffer: backup,
  });
  await expect(page.getByText("Backup restored locally")).toBeVisible();

  await page.getByRole("button", { name: "File Manager" }).first().click();
  const original = page.locator(".nx-file-row").filter({ hasText: "capacity-0.txt" });
  page.once("dialog", dialog => dialog.accept("renamed-capacity-0.txt"));
  await original.getByTitle("Rename").click();
  await expect(page.getByRole("button", { name: "renamed-capacity-0.txt" })).toBeVisible();
  await expect(page.getByRole("button", { name: "capacity-0.txt", exact: true })).toHaveCount(0);

  await page.reload();
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "File Manager" }).first().click();
  await expect(page.getByRole("button", { name: "renamed-capacity-0.txt" })).toBeVisible();
  await expect(page.getByRole("button", { name: "capacity-0.txt", exact: true })).toHaveCount(0);
});


test("JavaScript execution cannot flood the executor through worker-global postMessage", async ({ page }) => {
  await page.goto("/nexus.html");
  await expect(page.getByText("Local workspace ready · IndexedDB")).toBeVisible();
  await page.getByRole("button", { name: "Code Studio" }).first().click();
  await page.getByRole("textbox", { name: "Code editor" }).fill(`
    console.log("WORKER_POSTMESSAGE_API_" + typeof self.postMessage);
    console.log("WORKER_GLOBAL_POSTMESSAGE_API_" + typeof postMessage);
    if (typeof self.postMessage === "function") {
      self.postMessage({ type: "untrusted-flood", payload: "x".repeat(1000000) });
      console.log("WORKER_POSTMESSAGE_REMAINS_ENABLED");
    } else {
      console.log("WORKER_POSTMESSAGE_BLOCKED");
    }
  `);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const output = page.locator(".nx-output");
  await expect(output).toContainText("WORKER_POSTMESSAGE_API_undefined", { timeout: 7000 });
  await expect(output).toContainText("WORKER_GLOBAL_POSTMESSAGE_API_undefined");
  await expect(output).toContainText("WORKER_POSTMESSAGE_BLOCKED");
  await expect(output).not.toContainText("WORKER_POSTMESSAGE_REMAINS_ENABLED");
});
