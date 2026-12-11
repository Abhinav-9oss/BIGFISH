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

## Status

The platform shell, API Worker, D1 schema and CI foundation are in place. Authentication, provider integrations, local inference, agent execution, persistent memory APIs and training workflows remain staged work. See `docs/architecture/roadmap.md`.
