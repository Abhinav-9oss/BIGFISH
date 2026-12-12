# BIGFISH NEXUS Browser and runtime strategy

## Decision

NEXUS Browser is a first-party BIGFISH workspace, not a separate browser executable. It provides one browser-accessible surface for project files, code editing, execution controls, runtime status and agent activity.

BIGFISH keeps three execution targets behind one provider-neutral runtime interface:

1. **Browser-local runtime (first implementation):** JavaScript executes inside a short-lived, sandboxed iframe on the user's device. This works without ChromeOS Linux, extension Developer Mode or installing an app.
2. **Authorized device runtime (later):** An optional local service on a personally controlled or administrator-approved computer. A school-managed Chromebook must not be modified to bypass administrator restrictions.
3. **Cloud Linux runtime (later):** A separately isolated execution host connected to the BIGFISH control plane. It must not run arbitrary user code inside the API Worker process.

## Current implementation boundary

The initial NEXUS Browser UI provides:

- An authenticated cloud-backed file workspace scoped to the signed-in user.
- Save and restore of workspace text files through authenticated BIGFISH cloud storage.
- A JavaScript-only runner in an isolated iframe.
- A restrictive iframe sandbox and Content Security Policy that blocks network connections and access to the parent origin.
- A short execution deadline and explicit stop control.
- Clear runtime labels distinguishing browser-local execution from cloud and device runtimes.
- An authenticated `GET /v1/runtime/status` capability endpoint; it reports browser JavaScript as available and cloud/device runtimes as not configured/not connected without exposing secrets.

The initial browser runtime is **not Linux**. It cannot run shell commands, install operating-system packages, expose long-lived services, access the host filesystem, or continue running after the browser tab is closed. Workspace source files are stored in the authenticated BIGFISH cloud workspace; JavaScript execution remains local to the current browser tab.

## Cloud runtime economics

Cloudflare Containers provides a real isolated Linux environment, but current Cloudflare documentation lists it as Workers Paid only, with a $5/month minimum Workers Paid plan and additional usage-based container charges. It is not available on the Free plan. It is therefore not a mandatory dependency for the free-first BIGFISH baseline. Do not silently enable paid hosting or inference. Re-evaluate only after the account owner and a parent/guardian explicitly approve a budget and the account's current limits are checked. No paid plan, container or billing change is enabled by this implementation.

Cloudflare Workers are the control plane, not a general-purpose Linux host. Do not attempt to turn a normal Worker request into a persistent shell or long-running process.

Cloudflare Containers is a genuine Linux option, but the current Cloudflare documentation lists it as Workers Paid only. The published minimum Workers Paid plan is $5/month, and container CPU, memory, disk and network usage can add charges. It is not a free-plan runtime. Keep it disabled until the account owner and a parent/guardian explicitly approve a budget. This branch does not enable a paid plan, create a container, or alter billing.

The current browser execution control plane enforces one active run per workspace, 30 starts per rolling 24 hours, a three-second execution deadline, bounded output and one-minute stale-run expiry. It records browser execution metadata only; it does not make browser JavaScript a cloud Linux runtime. Workspace JSON export, restore and NEXUS-only deletion are available separately from BIGFISH account deletion.

No architecture may promise unlimited compute. Apply per-workspace CPU, memory, storage, execution-time, concurrency, network and daily usage limits. Stop or reject work safely when a limit is reached.

## Runtime interface

Future runtime adapters should expose a narrow, authenticated contract:

- `GET /health`: readiness, runtime type, supported capabilities, model IDs (when applicable), and resource limits.
- `POST /v1/execute`: create a bounded execution with an explicit workspace ID, task ID, language, input files, resource budget and idempotency key.
- `GET /v1/executions/:id`: report queued/running/succeeded/failed/cancelled state and bounded output.
- `POST /v1/executions/:id/cancel`: request cancellation.
- `GET /v1/files`, `PUT /v1/files/:path`, `DELETE /v1/files/:path`: workspace-scoped file operations, with path normalization and size limits.

The API must derive the workspace from the verified session, never trust a workspace ID supplied by the browser without checking membership. Runtime credentials remain server-side. Do not expose a generic unauthenticated shell endpoint.

## Security requirements before cloud/device execution

- One isolated execution boundary per workspace or execution; never evaluate user code in the API Worker process.
- Default-deny outbound network access. Add destination allowlists only for a documented use case.
- No access to BIGFISH secrets, AUTHCORE tokens, D1 bindings, or other tenants' files from the execution environment.
- Enforce execution deadlines, memory/CPU quotas, output limits, file count/size limits, concurrency caps and per-user rate limits.
- Validate and normalize all file paths; prevent traversal and symlink escapes.
- Use short-lived, scoped execution credentials and rotate/revoke them.
- Record audit events for start, stop, timeout and completion without logging secrets or unnecessary source content.
- Require explicit approval for actions that publish, deploy, send messages, or modify external accounts.
- Test cancellation, timeout, isolation, cross-workspace access denial, network denial, oversized output and restart recovery.

## Delivery sequence

### NEXUS-1 — Browser workspace foundation
- [x] Add NEXUS Browser to the authenticated BIGFISH navigation.
- [x] Add file editor with authenticated cloud save/restore.
- [x] Add isolated JavaScript execution with a deadline and stop control.
- [x] Label limitations and show cloud/device runtime states honestly.
- [x] Add nested cloud paths, folder management, text upload/download, rename and delete.
- [x] Persist and restore desktop window state across authenticated sessions.
- [ ] Verify TypeScript build and browser behavior in CI/preview.

### NEXUS-2 — Runtime control plane
- [ ] Define shared runtime and execution contracts.
- [x] Add authenticated runtime capability/status API (`GET /v1/runtime/status`).
- [x] Connect NEXUS Browser to the authenticated capability endpoint.
- [ ] Persist execution records, output references and audit events.
- [ ] Add per-workspace runtime quotas and cancellation semantics.

### NEXUS-3 — Authorized local connector
- [ ] Prototype a device connector on a personally controlled or administrator-approved machine.
- [ ] Use pairing codes, short-lived credentials and outbound-only connection setup.
- [ ] Add explicit user consent, revocation and device health reporting.
- [ ] Do not require Linux on a school-managed Chromebook.

### NEXUS-4 — Cloud execution provider
- [ ] Compare free and paid isolated execution options using current limits and terms.
- [ ] Add a cloud Linux adapter only after a real provider and budget are approved.
- [ ] Add tenant isolation, egress controls, quotas, lifecycle cleanup and abuse controls.
- [ ] Run security and load tests before enabling public execution.

### NEXUS-5 — Workspace sync and agent integration
- [ ] Add authenticated cloud file sync and version history.
- [ ] Connect agent tasks to approved runtime adapters.
- [ ] Add execution traces, replayable events and recovery.
- [ ] Add export and deletion workflows.

## Browser desktop shell

NEXUS Cloud Desktop is a desktop-style web environment rendered inside the authenticated BIGFISH page. It does not replace Chrome, ChromeOS, or the Chromebook operating system.

The first shell provides:
- A desktop surface with launchable app icons and a searchable Start menu.
- Independent app windows with focus, drag-to-move, minimize, maximize/restore, close, and browser-native resize controls.
- A taskbar with running-app switching and a live local clock.
- A Settings app for session-level wallpaper selection.
- A Cloud Files app that reads the signed-in user's workspace files through the authenticated cloud API.
- Code Studio, which hosts the existing isolated browser JavaScript runner.

Workspace file content is persisted by BIGFISH in D1. Cloud Files supports nested folders represented by workspace paths, text-file upload/download, rename, and delete. The API enforces a 100-file cap, 100 KB per text file, a 2 MB workspace payload cap, and a maximum eight path segments. Desktop wallpaper and a validated snapshot of open app windows are stored per authenticated user in BIGFISH D1 and restored across browser sessions and devices. Binary uploads, arbitrary host filesystem access, and Linux execution are not provided. No host OS controls, arbitrary Linux shell, or direct Chromebook filesystem access are provided.


## Provider-independent compute broker

NEXUS uses a provider-neutral compute broker. The desktop and workspace do not depend on a specific hosting vendor; provider integrations are adapters behind a capability contract.

### Automatic selection and fallback order

1. Shared/free providers that are healthy, compatible and within their published quota.
2. The user's explicitly connected and authorized cloud accounts.
3. Explicitly paired, user-authorized device nodes.
4. Browser-local execution, but only when the requested capabilities are supported.
5. Otherwise keep the task queued and explain what capability is missing.

A quota-exhausted or unhealthy provider is skipped. The broker must never treat an unavailable provider as available, claim browser JavaScript is Linux, or retry a task on a provider that cannot satisfy its capability requirements.

### Personal cloud-account fallback

A personal provider account is eligible only when all of the following are true:
- The user completed the provider's supported authorization/connection flow.
- The connection is active and the required scopes are present.
- The provider is healthy and has remaining quota.
- The selected execution fits the provider's capability and resource limits.

Credentials must be encrypted and isolated per user, never returned to the browser, logged, or stored as plaintext in D1. Prefer provider OAuth with narrow scopes and revocable tokens. If secure credential storage and token refresh are not implemented for a provider, that provider must remain unavailable rather than accepting an unsafe API-key shortcut.

### Spending and quota policy

- Paid execution is disabled by default.
- NEXUS must not create paid resources, upgrade plans, enable billing, or exceed an account's configured budget automatically.
- Paid usage requires explicit user approval with provider, estimated cost and spending ceiling shown before execution.
- Enforce each provider's quota and NEXUS workspace limits independently.
- No unlimited-compute claim: fail over across legitimate resources, never bypass provider limits.

### Adapter contract and trust boundary

Each adapter must report provider identity, account owner, health, capabilities, quota, cost class, resource limits and authorization status. The broker selects only compatible candidates. Provider adapters must use short-lived scoped credentials, isolated execution, per-workspace identity, cancellation, bounded output and audit events. Untrusted public volunteer nodes are not accepted automatically; they require explicit pairing and trust verification.

### Delivery status

The compute broker selection policy and unit tests are added as a foundation. This does not yet connect external cloud accounts or launch remote Linux containers. OAuth connection UX, encrypted per-user credential storage, provider-specific adapters, execution dispatch, migration, end-to-end tests and production deployment remain required before personal-account fallback is operational.
