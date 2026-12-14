# BIGFISH

**Independent Intelligence OS** — a local-first AI agent platform for workspaces, projects, agent teams, memory, tasks and collaboration.

## Core principles

- AI inference and agent execution run on the user's own device.
- No hosted model APIs, rented compute workers, remote browser workers or volunteer compute.
- No paid-provider fallback and no hidden cloud execution.
- BIGFISH owns workspace permissions, task lifecycle, agent orchestration and audit history.
- Credentials remain protected; browser code never receives server secrets.
- Memory is private by default; model-training consent stays off unless explicitly enabled.
- Agents must never claim actions they did not actually perform.
- All database queries involving user-controlled input use prepared statements / parameterized bindings.

## Architecture

- `apps/web`: React + TypeScript PWA and local AI runtime.
- `apps/api`: authenticated control-plane API for identity, workspace data, task records and synchronization.
- `apps/api/migrations`: versioned D1 schema migrations.
- `packages/contracts`: shared API contracts and domain types.
- `packages/intelligence`: provider-neutral agent orchestration and local model adapters.
- `packages/runtime`: legacy provider-neutral runtime contracts; hosted provisioning is not part of the active product.
- `docs/architecture`: architecture decisions, security model and delivery roadmap.

## Hosted control plane versus compute

BIGFISH still uses its existing Cloudflare Pages/Worker and EU D1 deployment for sign-in verification, workspace persistence, task leases and synchronization. This is the **control plane**, not an AI compute service.

The product's compute policy is local-only:

- Qwen3 inference runs in a Web Worker on the user's device, using WebGPU when available and WASM fallback where supported.
- The active browser runtime polls and claims tasks for the authenticated workspace.
- Recurring schedules are checked by the active browser runtime; they do not execute while the app is closed or the device sleeps.
- Remote Ollama workers, Cloudflare Cron execution, hosted model APIs, hosted Playwright/Chromium and volunteer nodes are disabled.
- If no local browser runtime is online, tasks remain queued. BIGFISH never sends them to a remote compute provider.

This design is not always-on. The browser tab/PWA must remain open and the device awake for inference and recurring schedule checks.

## Existing services

- Frontend: `https://bigfish-web.pages.dev`.
- Control-plane API: `https://bigfish-api.qurix-ai.workers.dev`.
- Database: Cloudflare D1 `bigfish-db` (EU jurisdiction).
- Identity: AUTHCORE; BIGFISH verifies short-lived EdDSA JWTs against AUTHCORE JWKS. Passwords stay with AUTHCORE.
- Global Chat: authenticated shared room with D1 persistence, reporting and per-user rate limits.

## Workspace capabilities

The API supports workspace bootstrap, project create/list, agent create/list/activate/pause, task create/list/cancel/retry/event history, private memory create/list/delete, usage records and budget controls. Workspace access is derived from the verified identity and checked server-side.

## Local Agent OS execution

The browser runtime uses the local model `onnx-community/Qwen3-0.6B-ONNX`. It registers the current browser as a private compute node, uses authenticated task leases, renews leases while inference is active, and stores bounded recovery metadata locally. The model executes in the browser worker; prompts are not sent to a hosted model provider.

The local scheduler endpoint only materializes due schedules for the authenticated user's workspace. It is called by the local browser runtime while running. The API does not run a background Cron dispatcher.

Browser automation that requires a remote Playwright service is disabled. Local model tasks can still execute; tasks requiring live website navigation must report that the capability is unavailable rather than pretending to browse.

## Development

Requirements: Node.js 20+ and npm 10+.

```sh
npm install
npm run dev:web
npm run dev:api
npm run typecheck
npm run build
npm run test
```

Set `VITE_API_BASE_URL` to the API origin when running the web app. Never place secrets in `VITE_*` variables.

## Delivery status

The platform shell, AUTHCORE verification, workspace APIs, D1 persistence, Global Chat, task queue and browser-local inference runtime exist. This local-only change moves recurring schedule dispatch into the active browser and removes the API Worker's Cron-triggered model execution path. It also disables remote browser automation and rejects non-browser compute-node registration.

The change must pass CI and be deployed before production can be described as running in local-only mode. Remaining work includes end-to-end live task verification on the target Chromebook, local browser automation via a user-device integration, semantic memory retrieval, export/deletion workflows, accessibility and production hardening. See `docs/architecture/roadmap.md`.
