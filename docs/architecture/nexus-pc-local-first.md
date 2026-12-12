# NEXUS PC — local-first product boundary

## Product decision

NEXUS PC is a browser-based desktop environment. Its standalone entry must start and remain useful without BIGFISH authentication, BIGFISH APIs, remote Linux, provider accounts, cloud storage, or a compute network. BIGFISH is a separate product and is not a runtime dependency of this NEXUS entry.

The current implementation is hosted in the BIGFISH Git repository and Pages project for development and preview convenience. That hosting arrangement does not make BIGFISH authentication or backend services dependencies of the standalone NEXUS runtime.

## Local-first architecture

- The desktop shell starts directly at `/nexus.html`, without account login.
- Workspace files and desktop settings persist in IndexedDB in the current browser profile.
- Users can create, edit, rename, delete, import, download, and organize local workspace files and folders.
- JSON backup export/import provides user-controlled backup and transfer; imported paths, file counts, per-file size, and total content size are validated.
- JavaScript execution runs in a short-lived browser Web Worker with a three-second timeout and bounded output. It is not Linux, a native terminal, or a persistent background process.
- The worker's response policy denies network connections, imported scripts, and nested workers; worker code is not given access to the page DOM or the NEXUS IndexedDB workspace.
- No cloud API calls, OAuth provider connections, remote execution, billing, or background sync are part of this standalone release.
- Any future sync/cloud capability must be an optional adapter behind stable storage/runtime interfaces and must not be required for startup or normal local use.

## Migration and safety guardrails

1. Keep the NEXUS standalone route independent from BIGFISH login, API tokens, and cloud runtime endpoints.
2. Keep local workspace data in IndexedDB rather than localStorage.
3. Validate imported paths, file counts, per-file content size, and aggregate content size before replacing stored files.
4. Keep browser code execution bounded, cancellable, and covered by tests. Never describe it as a Linux VM or unrestricted shell.
5. Do not modify BIGFISH production data, provision paid infrastructure, merge this pull request, or publish a production NEXUS domain without the required separate approval.
6. Treat browser-local data as device/profile-local. Clearing site data or changing browsers can remove or make the workspace unavailable; users should export backups they want to keep.

## Delivery gates

### Gate A — Independent startup
- [x] NEXUS opens directly without BIGFISH login.
- [x] The standalone startup path does not call BIGFISH AUTHCORE or API endpoints.
- [x] Desktop settings and workspace files persist across reloads in the same browser profile.

### Gate B — Local workspace
- [x] Create, edit, rename, delete, and organize files/folders.
- [x] Import and download local files.
- [x] Export/import workspace backups with validation and size limits.
- [x] Browser tests cover core file lifecycle and backup restoration.

### Gate C — Desktop experience
- [x] Local app windows, Start menu, taskbar, wallpaper settings, and system information panel.
- [x] Desktop and Chromebook-sized viewport checks.
- [ ] Drag/resize window management and broader desktop interaction polish remain future work.

### Gate D — Bounded local execution
- [x] Run JavaScript in a short-lived Web Worker.
- [x] Enforce a three-second execution timeout and bounded output.
- [x] Deny worker network access and access to the page DOM and local workspace database.
- [x] Browser tests cover execution, timeout, worker API restrictions, and output flooding.
- [ ] This is a browser JavaScript runner, not a general-purpose terminal or Linux environment.

### Gate E — Release
- [x] Typecheck, production build, unit tests, and standalone Playwright tests pass in the latest recorded PR CI run.
- [x] The deployed branch preview has been checked for standalone startup, worker execution, CSP, security headers, and Chromebook-sized viewport behavior.
- [ ] Independent review and approval are still pending.
- [ ] Merge and production release are separate decisions and have not been performed.

## Scope boundary

This release is a local browser desktop, not a complete native operating system. Direct host filesystem access, arbitrary native apps, unrestricted shell commands, Linux containers, remote compute, and cross-device cloud sync are out of scope. Future cloud runtime support may be reconsidered only after the standalone local-first product is complete and separately approved.

## Current implementation checkpoint

The standalone entry is `apps/web/nexus.html`, served at `/nexus.html`. It mounts `NexusPCApp` directly and does not mount the BIGFISH app or AUTHCORE login.

- `apps/web/src/nexus-local-store.ts`: versioned IndexedDB stores for workspace files and desktop settings, plus backup validation.
- `apps/web/src/NexusPCApp.tsx`: standalone desktop, app windows, Start menu, taskbar, local file/folder actions, editor, settings, system panel, and JSON backup/restore.
- `apps/web/public/nexus-executor.html`: isolated executor document containing the short-lived inline JavaScript Web Worker, with disabled network/storage/cross-context APIs and bounded output.
- `apps/web/public/_headers`: separate restrictive page and worker Content Security Policies and security headers.
- `apps/web/test/nexus-standalone.spec.mjs`: browser tests for independent startup, persistence, file/folder lifecycle, backup round-trip, worker execution restrictions, timeout, output limits, viewport fit, and deployed preview behavior.
- `apps/web/vite.config.ts`: emits both BIGFISH and standalone NEXUS entry points in the same web build.

### Launching the standalone entry

- In the deployed branch preview, open `/nexus.html` on that preview URL.
- For local development from the repository root, run `npm run dev:web`, then open `/nexus.html` on the Vite server.
- The BIGFISH root entry remains separate and keeps its existing login flow.

### Repository and release status

- Repository: `Abhinav-9oss/BIGFISH`.
- Clean release branch: `release/nexus-clean-mainline-20261212`, based directly on current `main`.
- Pull request: [#38 — NEXUS PC: standalone local-first browser desktop](https://github.com/Abhinav-9oss/BIGFISH/pull/38).
- The earlier PR #21 carries superseded commit history and is not the release candidate. Do not merge it.
- Fresh CI and branch-preview security verification for PR #38 must pass before review approval.
- This branch changes only the 12-file NEXUS standalone delta; BIGFISH browser-runtime/API/migration implementation remains in `main`.

This is a release candidate under verification, not a production release. NEXUS is not yet in a separate GitHub repository or a separate Cloudflare Pages project. Do not merge the PR, change BIGFISH production routing, or publish a production NEXUS domain without a separate release decision.
