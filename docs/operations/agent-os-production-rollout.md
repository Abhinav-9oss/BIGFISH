# BIGFISH Agent OS — production rollout

## Current production findings

Checked against the live Cloudflare account on 2026-12-11:

- The `bigfish-api` Worker is deployed and bound to `bigfish-db`.
- The live D1 database contains the existing BIGFISH schema through task execution state (migration 0004).
- The live D1 database does not yet contain `agent_schedules`, `agent_runtime_heartbeats`, or the Agent OS delegation columns introduced by migration 0005.
- The deployed Worker currently has no Cron Triggers configured.
- The Worker currently has no secret bindings for `LOCAL_RUNTIME_URL`, `LOCAL_RUNTIME_TOKEN`, or `LOCAL_MODEL_ID`.
- A full D1 SQL export completed before rollout preparation. Keep the export URL private; it is time-limited.

## Required GitHub Actions configuration

Create these repository Actions secrets:

- `CLOUDFLARE_API_TOKEN`: scoped to the BIGFISH account with permission to deploy Workers and manage D1 migrations.
- `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare account identifier.

The `production` GitHub Environment can require a reviewer before deployment. The deployment workflow runs only on `main`/ `master` pushes or an explicit workflow dispatch. It verifies source, applies D1 migrations, deploys the Worker, then checks the live API.

## Deployment order

Do not deploy the Agent OS Worker before its D1 migration.

From the repository root, the equivalent commands are:

```sh
npx wrangler d1 migrations apply bigfish-db --remote --config apps/api/wrangler.toml
npx wrangler deploy --config apps/api/wrangler.toml
```

The deployment workflow performs these in that order. Migration 0005 is additive: it adds task metadata/indexes and creates the schedule and runtime-heartbeat tables. Do not manually execute its SQL through the D1 query API; Wrangler must track the migration as applied.

After deployment, verify:

1. `GET /health` returns success.
2. `GET /v1/status` reports BIGFISH and online persistence.
3. An unauthenticated `GET /v1/agent-os/status` returns 401 (the route exists and remains protected).
4. Authenticated Agent OS status returns the new tables and reports runtime readiness accurately.
5. Cloudflare shows the `*/5 * * * *` Cron Trigger.

## Local model runtime is a separate prerequisite

The Worker does not include an inference model. BIGFISH deliberately has no paid hosted-model fallback. To execute agent tasks, an operator must run the Ollama + runtime bridge stack on an always-on computer and expose it through HTTPS Cloudflare Tunnel.

Then configure these Worker secrets:

- `LOCAL_RUNTIME_URL`: HTTPS tunnel URL.
- `LOCAL_RUNTIME_TOKEN`: same private bearer token configured in the runtime container.
- `LOCAL_MODEL_ID`: exact allowlisted Ollama model ID.

The real values must never be committed to Git or placed in frontend variables. A Chromebook is not a suitable always-on inference host. Until a host and tunnel are configured, Agent OS can persist schedules and tasks, but queued tasks will not execute; the status endpoint should report the runtime as not configured.

## Release gate

- Keep PR #4 open and unmerged until the latest head commit has a successful CI run.
- Review the full D1 migration chain in CI before rollout.
- Do not mark Agent OS fully operational until the production migration, Worker deployment, Cron Trigger, and local runtime health check are all verified.
