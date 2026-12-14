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
- `packages/intelligence`: provider-neutral model routing, local inference adapters, orchestration and agent execution engine.
- `packages/runtime`: provider-independent compute runtime broker, hosted/device/browser capability contracts, worker lifecycle and durable checkpoint interfaces.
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

The provider-neutral agent engine and D1 task store support leases, bounded retries, cancellation and event history. The production Worker has a five-minute Cron Trigger and the scheduled dispatcher is scoped to exactly one explicitly configured workspace through `WORKER_AGENT_WORKSPACE_ID`; it fails closed if that scope is missing.

Execution is deliberately **local-runtime-only** until a compatible hosted runtime provider is selected, integrated and verified. The provider-independent runtime contracts live in `packages/runtime`; they do not provision infrastructure by themselves. The scheduled worker stays disabled until the platform operator configures the workspace scope and all three settings:

- `LOCAL_RUNTIME_URL`: HTTPS base URL for a self-hosted runtime implementing `GET /health` and `POST /v1/chat/completions`.
- `LOCAL_RUNTIME_TOKEN`: bearer token stored as a Worker secret, never committed to source.
- `LOCAL_MODEL_ID`: a model ID reported by the runtime health endpoint.

The health response must include `{ "ready": true, "modelIds": ["..."] }`. The chat-completions response must include a non-empty assistant message and verifiable prompt/completion token usage. The runtime must enforce the requested output token limit.

No external or paid model provider is used as a fallback. Production D1 migrations through `0006_compute_usage_daily.sql` and the five-minute Worker Cron Trigger are deployed, but the live Worker has not been configured with a verified self-hosted model host, workspace scope, and runtime credentials. Until those operator-controlled settings exist and the runtime health check succeeds, tasks remain safely queued. BIGFISH's Cloudflare infrastructure still has plan-specific usage limits; this design does not promise unlimited compute or hosting.

## Chromebook runtime recovery

The browser-based Qwen runtime supports optional auto-resume. When enabled, BIGFISH restores the selected WebGPU/WASM preference after the user returns and authenticates. A small browser-local marker stores only the active task ID, title and start time; task prompts, results, credentials and durable retry state remain in authenticated D1 storage.

Closing the tab or powering off the Chromebook stops local inference. D1 lease expiry and bounded retry make interrupted tasks eligible again; this is not background execution while the device is off. Auto-resume is opt-in and can be disabled at any time. See `docs/architecture/chromebook-runtime-resume.md`.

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

The platform shell, AUTHCORE verification, workspace APIs, D1 persistence, Global Chat and provider-neutral agent engine are implemented. The API Worker, D1 schema through migration 0006, and five-minute Cron Trigger are deployed. Model-backed task execution is not yet production-ready: the single-workspace scope and separately operated local model runtime must be configured and live-verified. The separate browser service also requires operator-hosted infrastructure and server-side credentials before browser research can run. Semantic memory retrieval, model evaluation/training governance, end-to-end browser tests, export/deletion workflows and several production-hardening tasks remain roadmap work. See `docs/architecture/roadmap.md`.
