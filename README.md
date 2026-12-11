# BIGFISH

An independent AI platform foundation.

## Build principles

- Build the platform before training or fine-tuning models.
- Keep the intelligence orchestration layer independent from model providers.
- Never require end users to supply provider API keys.
- Keep provider credentials server-side and enforce quotas and cost controls.
- Design local-model support as a pluggable runtime.
- Treat memory, agent execution, permissions, and auditability as core platform services.

## Architecture

- `apps/web`: React + TypeScript OS-style workspace.
- `apps/api`: Cloudflare Worker API.
- `apps/api/migrations`: versioned D1 schema migrations.
- `packages/contracts`: shared API contracts and domain types.
- `docs/architecture`: architecture decisions, security model and delivery roadmap.

## Infrastructure provisioned

- Cloudflare Pages project: `bigfish-web` — `https://bigfish-web.pages.dev`.
- Cloudflare Worker: `bigfish-api` — `https://bigfish-api.qurix-ai.workers.dev`.
- Cloudflare D1 database: `bigfish-db` (EU jurisdiction).
- The API exposes read-only health and platform-status routes. Inference and user-data mutations remain disabled until identity, workspace authorization, quotas and spend controls are implemented.

## Development

Requirements: Node.js 20+ and npm 10+.

```sh
npm install
npm run dev:web
npm run dev:api
npm run typecheck
npm run build
```

Set `VITE_API_BASE_URL` to the API origin when running the web app. Never place provider secrets in `VITE_*` variables.

## Identity and workspace API

BIGFISH uses AUTHCORE for sign-in. The API verifies short-lived EdDSA JWTs against the AUTHCORE JWKS before initializing a personal workspace or accessing projects, agents and tasks. Passwords remain with AUTHCORE. Browser sessions keep the short-lived token in tab-scoped session storage; the API does not trust a token merely because it was returned by the browser.

The API currently supports workspace bootstrap, project create/list, agent create/list/activate/pause, task create/list/cancel/retry/event history and private memory create/list/delete. D1 stores task leases, retry state and event history. A provider-neutral agent engine and D1 task store are implemented, but the queue consumer is not deployed yet. The intelligence request route remains disabled until a provider is configured and a workspace budget is explicitly enabled.

## Status

The platform shell, API Worker, EU D1 schema, AUTHCORE JWT verification, workspace bootstrap, project/agent/task persistence, Pages deployment and CI smoke checks are in place. Provider integrations, local inference, task execution, persistent memory APIs and training workflows remain staged work. See `docs/architecture/roadmap.md`.
