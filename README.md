# BIGFISH

**Independent Intelligence OS** — a cloud-first platform foundation for workspaces, projects, agents, memory and a global community.

## Non-negotiable build principles

- BIGFISH owns its control plane, permissions, workspace data, task lifecycle and agent orchestration.
- Core features must not require a paid third-party AI API.
- No automatic fallback to a paid model provider. A local runtime is the first execution target.
- Never require end users to supply provider API keys.
- Keep credentials server-side and enforce quotas, rate limits and resource controls.
- Build the platform before model training or fine-tuning.
- Keep memory private by default; training consent remains off unless a user explicitly opts in.
- Never claim an agent performed an action unless the corresponding tool actually ran and returned evidence.

## Architecture

- `apps/web`: React + TypeScript workspace UI, deployed to Cloudflare Pages.
- `apps/api`: Cloudflare Worker API.
- `apps/api/migrations`: versioned Cloudflare D1 schema migrations.
- `packages/contracts`: shared API contracts and domain types.
- `packages/intelligence`: provider-neutral routing, local runtime adapter, orchestration and agent execution engine.
- `docs/architecture`: architecture decisions, security model and delivery roadmap.

## Existing infrastructure

- Frontend: `https://bigfish-web.pages.dev`.
- API: `https://bigfish-api.qurix-ai.workers.dev`.
- Database: Cloudflare D1 `bigfish-db` (EU jurisdiction).
- Identity: AUTHCORE; BIGFISH verifies short-lived EdDSA JWTs against AUTHCORE JWKS. Passwords stay with AUTHCORE.
- Global Chat: one shared authenticated room with centrally stored messages, reporting and per-user rate limits.

## Workspace capabilities

The API supports workspace bootstrap, project create/list, agent create/list/activate/pause, task create/list/cancel/retry/event history, private memory create/list/delete, usage records and budget controls. Workspace access is derived from the verified identity and checked server-side.

## Agent execution

The provider-neutral agent engine and D1 task store support leases, bounded retries, cancellation and event history. A scheduled D1 dispatcher is configured to check up to three workspaces every five minutes once deployed.

Execution is deliberately **local-runtime-only**. The scheduled worker stays disabled until the platform operator configures all three settings:

- `LOCAL_RUNTIME_URL`: HTTPS base URL for a self-hosted runtime implementing `GET /health` and `POST /v1/chat/completions`.
- `LOCAL_RUNTIME_TOKEN`: bearer token stored as a Worker secret, never committed to source.
- `LOCAL_MODEL_ID`: a model ID reported by the runtime health endpoint.

The health response must include `{ "ready": true, "modelIds": ["..."] }`. The chat-completions response must include a non-empty assistant message and verifiable prompt/completion token usage. The runtime must enforce the requested output token limit.

No external or paid model provider is used as a fallback. Until a self-hosted runtime is available and configured, tasks remain safely queued. BIGFISH's Cloudflare infrastructure still has plan-specific usage limits; this design does not promise unlimited compute or hosting.

## NEXUS Cloud Desktop and runtimes

BIGFISH includes NEXUS, a desktop-style environment that runs inside the browser on devices such as Chromebooks. The shell includes a Start menu, taskbar, desktop icons, movable app windows, Code Studio, Cloud Files, Settings, System Info, a sandboxed Browser app, an App Library, Notifications and a Runtime Manager. Workspace files, desktop wallpaper preferences, and the open-window desktop layout are stored in authenticated, per-user Cloudflare D1 records and can follow the account across browser sessions and devices. Cloud Files supports nested folders, text-file upload/download, rename, and delete within bounded per-user quotas.

Code Studio's first execution prototype runs JavaScript in a short-lived, isolated browser frame and worker. It is not a Linux shell, cannot access the Chromebook host filesystem, and does not provide background processes or unrestricted network access. A future authorized device connector and an isolated cloud Linux provider will use the same runtime boundary. Cloud Linux hosting is not enabled by default; Cloudflare Sandbox/Containers currently requires a paid Workers plan, so it is excluded from the free-first baseline unless the platform owner approves a budget. See `docs/architecture/nexus-browser-runtime.md`.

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

The platform shell, AUTHCORE verification, workspace APIs, D1 persistence, Global Chat and provider-neutral agent engine are implemented. The scheduled local-only dispatcher is implemented in the repository but requires deployment and a separately operated local runtime before it can execute model-backed tasks. Semantic memory retrieval, model evaluation/training governance, broader platform-wide browser coverage, export/deletion workflows and production operations remain roadmap work. See `docs/architecture/roadmap.md`.
