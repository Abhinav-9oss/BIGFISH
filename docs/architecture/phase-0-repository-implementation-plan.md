# BIGFISH Phase 0 — Additive Repository Implementation Plan

**Status:** Repository-specific implementation baseline  
**Target branch:** `main` (changes are proposed through a feature branch and pull request)  
**Repository:** `Abhinav-9oss/BIGFISH`  
**Baseline inspected:** `main` at `91a87ed0ae463cb51223c88411a7c989a87930b4`

## 1. Non-destructive change policy

This plan is explicitly additive.

- Do not delete, rename, move, replace, or overwrite existing projects, features, documents, migrations, workflows, environment files, or deployment configuration.
- Do not replace the current npm workspace with pnpm.
- Do not replace Cloudflare Workers or D1 with Fastify, PostgreSQL, or Prisma.
- Do not replace the current AUTHCORE authentication flow.
- Do not change production secrets, deployment bindings, URLs, or provider enablement.
- Add new capabilities behind existing interfaces and preserve existing API behavior.
- All implementation changes must be made on a new branch and reviewed through a pull request.
- Existing open pull requests and their branches are out of scope; do not rebase, merge, or modify them as part of this work.

If a future requirement conflicts with an existing feature, stop and propose a compatibility layer or migration plan rather than removing the existing feature.

## 2. Current repository architecture (verified)

The repository is already an active Cloudflare-based platform. Phase 0 must formalize and extend it rather than bootstrap a second application beside it.

| Existing path | Current responsibility | Phase 0 treatment |
|---|---|---|
| `apps/web` | React/Vite dashboard and workspace UI | Preserve; add UI only when required |
| `apps/api` | Cloudflare Worker API, AUTHCORE JWT verification, D1 access and API routes | Preserve; add route modules/contracts incrementally |
| `apps/runtime` | Local runtime bridge and tests | Preserve; do not change runtime behavior in Phase 0 |
| `packages/contracts` | Shared TypeScript API contracts | Extend additively |
| `packages/intelligence` | Model routing, provider adapters, usage interfaces and agent execution | Preserve; add interfaces without breaking existing exports |
| `apps/api/migrations` | Existing D1 schema history used by repository validation | Preserve all migrations and their order |
| `apps/api/agent-os-migrations` | Production D1 migration directory configured by Wrangler | Add future production migrations here, with unique increasing names |
| `docs/architecture` | Existing architecture and roadmap documents | Add this plan; do not replace existing docs |
| `.github/workflows/ci.yml` | Existing build, typecheck, migration checks, smoke tests and dependency audits | Preserve; add independent checks or additive steps only |
| `.github/workflows/deploy-api.yml` | Existing API deployment workflow | Preserve |

The production D1 binding and migration directory are configured in `apps/api/wrangler.toml`. Production migrations must therefore be designed for D1/SQLite and the configured `agent-os-migrations` directory. The repository's existing `apps/api/migrations` directory is separately used by CI to validate the legacy/full schema chain.

## 3. Repository-specific package map

### Existing packages — retain

```text
apps/
  api/                    Cloudflare Worker API (Hono-style Fetch handler)
  web/                    React + Vite web application
  runtime/                Local runtime bridge

packages/
  contracts/              Shared TypeScript contracts
  intelligence/           Routing, adapters, orchestration, agent engine

docs/
  architecture/           Architecture decisions and roadmap
  operations/              Production rollout and operational guidance

apps/api/
  migrations/              Existing D1 schema chain (preserve)
  agent-os-migrations/     Production D1 migration chain (preserve)
```

### Additive target structure

Only create these paths when the corresponding implementation is ready. Do not create empty packages merely to imitate a generic monorepo.

```text
apps/api/src/
  routes/                  New route modules extracted incrementally
  middleware/              Shared request/auth/policy middleware
  services/                Application services
  repositories/             D1 repository adapters

packages/contracts/src/
  api/                     Request/response contract modules
  events/                  Versioned domain event contracts

packages/intelligence/src/
  interfaces/              Stable engine/provider interfaces
  policies/                Routing and tool permission policies

docs/
  api/openapi-v1.yaml       Public API contract
  database/                 D1 schema and migration design
  security/                 Tenant and runtime security design
  testing/                  Acceptance and contract test plans
```

The existing flat source files remain valid during incremental extraction. Moving them is not a Phase 0 requirement.

## 4. Runtime and dependency decisions

### Runtime

- Cloudflare Workers for the public API.
- Cloudflare D1 (SQLite-compatible) for current durable application data.
- Cloudflare Pages for the existing web application.
- Node.js 22 in current CI, matching the existing workflow.
- npm workspaces as declared in the existing root `package.json`.
- Wrangler as the Cloudflare development/deployment tool.

Do not upgrade the runtime or package manager as part of this baseline. Any runtime upgrade requires its own compatibility PR and CI evidence.

### Exact existing dependency declarations

The following versions are taken from the current manifests, not newly invented replacements:

| Package | Existing declared version | Location |
|---|---:|---|
| TypeScript | `^5.7.3` | API, web, contracts and intelligence manifests |
| Wrangler | `^4.86.0` | `apps/api/package.json` |
| `@cloudflare/workers-types` | `^4.20241230.0` | `apps/api/package.json` |
| React | `^18.3.1` | `apps/web/package.json` |
| React DOM | `^18.3.1` | `apps/web/package.json` |
| Vite | `^6.0.7` | `apps/web/package.json` |
| `@vitejs/plugin-react` | `^4.3.4` | `apps/web/package.json` |
| `lucide-react` | `^0.468.0` | `apps/web/package.json` |
| `@huggingface/transformers` | `4.3.2` | `apps/web/package.json` |

The root manifest currently uses npm workspaces and has no root dependency list. Preserve the existing package manifests.

### Proposed additions — only after an implementation PR

- OpenAPI linting: pin a reviewed Redocly CLI version in the new additive workflow.
- Runtime request validation: choose a validator only after comparing bundle size and Worker compatibility; avoid adding Zod or another dependency speculatively.
- Event transport: use D1 transactional batches and an outbox first. Add an external broker only when measured throughput or delivery requirements justify it.
- Browser engine: implement the already selected CDP-native abstraction in its own later phase; keep Playwright/Puppeteer compatibility adapters optional.
- Do not add Prisma or PostgreSQL to the current production path. Prisma is not the ORM for this D1-based architecture.

## 5. Database implementation plan

### Database technology

D1 is the current database. The Phase 0 schema plan is therefore expressed as additive SQLite/D1 migrations, not Prisma migrations.

### Existing schema concepts

The current database already contains users, workspaces, workspace membership, projects, agents, tasks, memories, audit events, provider configurations, usage records, usage budgets/reservations, task events, agent schedules and runtime heartbeats.

Do not duplicate these entities in a parallel schema.

### Future additive reliability migration

Proposed production migration name:

`apps/api/agent-os-migrations/0002_phase0_reliability.sql`

This migration is a design target, not yet applied. Before creating it, verify the live production D1 schema against the complete migration chain and confirm the existing `agent-os-migrations/0001_agent_os_execution.sql` baseline.

Proposed tables:

1. `idempotency_records`
   - `id` primary key
   - `workspace_id` foreign key to workspaces
   - `idempotency_key` bounded opaque client key
   - `request_hash` SHA-256 digest of normalized request
   - `response_json` nullable JSON text
   - `status` constrained to pending/completed/failed
   - `created_at`, `expires_at`
   - unique constraint on `(workspace_id, idempotency_key)`
   - index for expiration cleanup

2. `outbox_events`
   - `id` primary key
   - `workspace_id` foreign key to workspaces
   - `event_type` and `event_version`
   - `aggregate_type` and `aggregate_id`
   - `payload_json`
   - `created_at`, `published_at`
   - `attempt_count`, `last_error_code`
   - index for unpublished events ordered by creation time

The implementation must write the domain record and its outbox event in one D1 batch. Consumers must be idempotent because delivery is at-least-once. Never store credentials, access tokens, or raw secrets in event payloads.

### Migration acceptance checks

- Apply the complete legacy D1 chain to an empty SQLite database.
- Apply the production migration chain independently to an empty SQLite database using its actual baseline.
- Verify all existing tables and columns remain present.
- Verify foreign-key checks return no rows.
- Verify unique idempotency key behavior per workspace.
- Verify expiration indexes exist.
- Verify an outbox record can be inserted in the same transaction batch as a domain mutation.
- Verify a failed consumer can retry without duplicating side effects.
- Do not apply a migration to production until a staging D1 database passes these checks.

## 6. API contract strategy

The current API is implemented in `apps/api/src/index.ts`. The additive OpenAPI contract is stored at `docs/api/openapi-v1.yaml`.

The contract documents the existing routes; it does not invent a new Fastify API or change current URL paths. New routes must be versioned and added to the OpenAPI document before implementation.

Contract rules:

- Existing route paths and response shapes remain backward compatible.
- Protected routes require the existing AUTHCORE bearer token.
- Health and public platform status routes remain public as implemented.
- Workspace IDs are derived from authenticated membership on the server; clients cannot choose another workspace by supplying an arbitrary ID.
- Every resource query must include the authenticated workspace boundary.
- Errors use the existing stable error-code pattern.
- Request size, string length, enum and pagination bounds must be explicit.
- Idempotency support is introduced as an optional header; requests without it retain current behavior until the handler is upgraded.
- OpenAPI is a contract artifact. It must be checked against implementation before declaring full conformance.

## 7. Service interfaces

Keep the existing `@bigfish/contracts` and `@bigfish/intelligence` packages as the stable shared surface.

Add interfaces incrementally:

- `TenantContext`: authenticated user ID, workspace ID and membership role.
- `RequestContext`: request ID, tenant context and cancellation signal.
- `IdempotencyStore`: begin, complete, fail and expire operations.
- `OutboxStore`: append and claim pending events.
- `EventPublisher`: publish a versioned event envelope.
- `TaskRepository`: create, retrieve and transition tasks within one workspace.
- `AgentRepository`: existing workspace-scoped agent reads plus additive operations.
- `BrowserEngine`: later-phase CDP session lifecycle and page operations; not implemented in Phase 0.

Every repository interface must take an explicit workspace/tenant context for tenant-owned records. Avoid exposing raw D1 statements to application or UI packages.

## 8. CI workflow strategy

Preserve `.github/workflows/ci.yml` and `.github/workflows/deploy-api.yml`.

The current CI already runs type checks, builds, intelligence tests, runtime bridge tests, D1 migration checks, live API/AUTHCORE smoke tests, and dependency audits.

Add a separate contract validation workflow at `.github/workflows/phase-0-contracts.yml`. It must:
1. Run on pull requests and pushes to main.
2. Check out the repository with read-only permissions.
3. Validate `docs/api/openapi-v1.yaml` using a pinned OpenAPI linter.
4. Never deploy or change Cloudflare resources.
5. Never require production secrets.

Migration validation for a future `0002_phase0_reliability.sql` must be added as a separate test step only when that migration is actually introduced. Do not make CI claim to validate a migration that does not exist.

## 9. Phase 0 acceptance gates

- [ ] Existing project tree and all existing documents remain present.
- [ ] Existing package manager and deployment targets remain unchanged.
- [ ] Existing build, typecheck and test commands still pass.
- [ ] OpenAPI contract lints successfully.
- [ ] Contract route inventory matches the current Worker implementation.
- [ ] Existing D1 migration chains still pass independently.
- [ ] Any new migration is additive and tested against an empty database.
- [ ] Tenant-boundary tests cover cross-workspace reads and writes.
- [ ] Idempotency tests cover duplicate keys, mismatched request hashes and expiry.
- [ ] Outbox tests cover atomic append, retry and duplicate delivery.
- [ ] No existing CI or deployment workflow is removed or replaced.
- [ ] Pull request diff contains no deletions of existing features or documents.

Phase 0 is complete only when the checks relevant to the implemented scope are backed by actual CI results. Documentation alone is not evidence that runtime features are implemented.
