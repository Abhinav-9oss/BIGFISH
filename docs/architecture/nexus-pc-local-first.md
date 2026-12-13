# NEXUS PC — free local-first desktop

## Product boundary

NEXUS PC is a browser-based desktop workspace, not a remote computer. It must start and remain useful without a cloud VM, hosted Chromium, container, remote browser session, browser-provider account, paid compute plan, or BIGFISH authentication.

BIGFISH remains a separate platform. Its browser-agent runtime and backend APIs are retained for BIGFISH's own agent workflows; the NEXUS PC desktop does not call or depend on them.

## Free architecture

- Static web application served from the existing Pages project/branch preview.
- Desktop settings and workspace files persist in IndexedDB in the current browser profile.
- No required account, server-side workspace, cloud sync, or runtime API.
- File/folder management, local imports/exports and JSON workspace backup/restore.
- JavaScript Code Studio executes in a short-lived isolated browser worker with a three-second timeout and bounded output; it is not Linux, Node.js, a native terminal, or a general-purpose VM.
- NEXUS Browser loads HTTPS websites directly in the user's browser using an iframe. A website may block embedding or third-party cookies. NEXUS cannot override those policies; the supported fallback is opening that site in a normal browser tab.
- NEXUS Knowledge is a curated offline reference library, not a trained model. It adds searchable help without inference API calls or model-training compute.

## Local data and recovery

Workspace files and desktop settings are stored in IndexedDB for the current browser profile. This is not encrypted cloud backup or cross-device sync. Clearing site data, changing browser profiles or using another device can make local files unavailable. Users should export a JSON backup from Settings and keep it somewhere safe.

Backup imports validate paths, file counts, per-file size and total content size before replacing stored files. Database writes use IndexedDB transactions.

## Security boundary

- The standalone startup route does not authenticate against BIGFISH AUTHCORE or call BIGFISH APIs.
- The NEXUS page has a route-specific CSP that allows HTTPS frames but restricts scripts, network connections, workers, object embedding and form submission.
- The code executor is a separate sandboxed document with no network, storage or nested-frame access; the worker is short-lived and output is bounded.
- The website iframe is sandboxed. It is not a security bypass and cannot guarantee compatibility with sites that disallow embedding.
- The browser-local data is not protected against someone who already has access to the unlocked browser profile.

## Included desktop apps

- File Manager — local workspace files and folders.
- Code Studio — bounded JavaScript practice runner.
- Settings — appearance and JSON backup/restore.
- System — browser storage and runtime information.
- NEXUS Browser — local HTTPS iframe browser and social-site launch shortcuts.
- NEXUS Knowledge — searchable offline help.

## Verification

The standalone Playwright suite covers independent startup, absence of BIGFISH API/auth requests, local browser navigation rules, Knowledge search, file/folder lifecycle, IndexedDB persistence, backup round-trip, sandboxed code execution, timeout/output bounds, and viewport layout. CI also verifies the deployed preview's CSP and executor isolation.

BIGFISH's own browser-runtime code, API routes, migrations, tests and Docker configuration remain unchanged by the NEXUS local-browser feature.

## Release boundary

This branch is a release candidate. Passing CI and a working branch preview are required before merge. Production deployment, production routing changes and a separate NEXUS domain are separate release decisions. No paid resources or payment method are required for the local desktop itself.
