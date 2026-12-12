# NEXUS PC — local-first product boundary

## Product decision

NEXUS PC is a browser-based desktop environment that must work without BIGFISH cloud services, remote Linux, provider accounts, cloud storage, or a compute network. BIGFISH remains a separate product and is not a runtime dependency.

The current BIGFISH PR #12 is a source reference and preview, not a production release. Its desktop UI and browser execution prototype are useful starting points, but the implementation is currently coupled to BIGFISH authentication and API endpoints. Do not merge that cloud-backed implementation into BIGFISH production as a shortcut.

## Local-first architecture

- The desktop shell starts without account login or API availability.
- Desktop preferences, installed-app state, window layout, and workspace metadata persist locally.
- User-created files are stored locally with IndexedDB (not localStorage for file contents).
- Export/import provides user-controlled backup and transfer between browsers/devices.
- Code execution remains an explicitly labelled, short-lived browser sandbox with strict time and output limits. It is not Linux, a native terminal, or a persistent background process.
- Browser navigation remains isolated and permission-limited.
- No cloud API calls, OAuth provider connections, remote execution, billing, or background sync are included in this release.
- Any future sync/cloud capability must be an optional adapter behind a stable storage/runtime interface and must not be required for startup or normal use.

## Migration guardrails

1. Preserve the existing BIGFISH PR #12 and its preview unchanged as a reference until the local-first build is independently verified.
2. Develop the local-first adaptation on `feat/nexus-pc-local-first`.
3. Remove runtime dependencies on BIGFISH tokens, `apiBase`, `/v1/nexus/*`, and `/v1/runtime/status` from the NEXUS PC user path.
4. Replace cloud file/settings persistence with a versioned IndexedDB repository, including schema upgrades and safe error handling.
5. Provide explicit JSON export/import and validate imported paths, file counts, and content sizes before writing.
6. Keep browser code execution isolated, bounded, cancellable, and covered by tests. Never claim it is a Linux VM.
7. Do not modify BIGFISH production data, deploy paid infrastructure, or merge PR #12 as part of this migration.

## Delivery gates

### Gate A — Independent startup
- NEXUS opens directly without BIGFISH login, API credentials, or network access.
- Reloading restores the local desktop state.

### Gate B — Local workspace
- Create, edit, rename, delete, and organize files/folders.
- Data survives reloads and browser restarts.
- Export/import round-trips the workspace and rejects malformed or oversized data.

### Gate C — Desktop experience
- Window lifecycle, taskbar, Start menu, app installation state, notifications, and settings work locally.
- Layout adapts to narrow screens and Chromebook-sized viewports.

### Gate D — Safe local execution
- Run supported JavaScript in an isolated worker/sandbox.
- Stop and timeout always release the execution UI.
- Network access and parent-page access are denied.
- Output and execution duration are bounded.

### Gate E — Release
- Typecheck, production build, unit tests, and Playwright end-to-end tests pass.
- A clean browser profile can use the app without BIGFISH services.
- Deploy a preview and verify the actual deployed build before calling it complete.

## Scope boundary

The current release is a local browser desktop, not a complete native operating system. Direct host filesystem access, arbitrary native apps, unrestricted shell commands, Linux containers, remote compute, and cross-device cloud sync are out of scope. Future cloud support may be reconsidered only after the local-first product is complete and separately approved.

## Current implementation checkpoint

The standalone entry is `apps/web/nexus.html`, served at `/nexus.html` by the web build. It mounts `NexusPCApp` directly and does not mount the BIGFISH `App` or AUTHCORE login.

- `src/nexus-local-store.ts`: versioned IndexedDB stores for workspace files and desktop settings.
- `src/NexusPCApp.tsx`: standalone desktop, Start menu, taskbar, windows, local file/folder actions, editor, settings, system panel, and JSON backup/restore.
- `public/nexus-worker.js`: short-lived JavaScript worker; network, shared-storage, and cross-context APIs are disabled, with the worker CSP denying connections and imported scripts.
- `test/nexus-standalone.spec.mjs`: browser tests for independent startup, reload persistence, code execution, wallpaper persistence, worker restrictions, and execution timeout.
- `vite.config.ts`: emits both BIGFISH and standalone NEXUS entry points in the same web build.

### Launching the standalone entry

- In a deployed preview, open `/nexus.html` on that preview's URL.
- For local development from the repository root, run `npm run dev:web`, then open `/nexus.html` on the Vite server.
- The existing BIGFISH root entry remains separate and keeps its existing login flow.

The browser test suite covers independent startup, IndexedDB reload persistence, local code execution, wallpaper restoration, disabled worker network/storage APIs, and execution timeout/cancellation.

This checkpoint is an implementation record, not a release sign-off. The app is currently developed in the BIGFISH repository on `feat/nexus-pc-local-first` and reviewed in draft PR #19. It is not yet a separate GitHub repository or a separate Cloudflare Pages project. Do not change BIGFISH production routing or publish a production NEXUS domain without a separate release decision.
