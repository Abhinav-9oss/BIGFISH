# Production Worker deployment

The API Worker is deployed separately from the Pages frontend. The repository's
Wrangler configuration declares the D1 binding and the five-minute scheduled
dispatcher, but those settings do not become active until the Worker is deployed.

## One-time GitHub setup

In the repository's **Settings → Environments → production → Environment secrets**,
add:

- `CLOUDFLARE_API_TOKEN`: a scoped Cloudflare API token with permission to deploy
  Workers scripts for this account.
- `CLOUDFLARE_ACCOUNT_ID`: the Cloudflare account identifier.

Keep both values in GitHub environment secrets. Never put API tokens in source
files, frontend variables, commits, or workflow output.

## Deploy

1. Merge the reviewed changes into `main`.
2. Open **Actions → BIGFISH Worker deployment → Run workflow**.
3. Run it against `main` and inspect the deployment result.

The workflow checks the API TypeScript package and then runs Wrangler from
`apps/api`. Wrangler reads `wrangler.toml`, uploads the current Worker code,
retains the declared D1 binding, and applies the configured Cron Trigger.

## Verify after deployment

Confirm all of the following in Cloudflare:

- Worker `bigfish-api` has a new successful deployment.
- Worker settings show the D1 binding named `DB`.
- Cron Triggers show `*/5 * * * *`.
- `https://bigfish-api.qurix-ai.workers.dev/health` responds successfully.
- Scheduled invocation history shows successful handler runs.

A successful Worker deployment does **not** mean local inference is ready.
Agent execution remains disabled until the operator configures
`LOCAL_RUNTIME_URL`, `LOCAL_RUNTIME_TOKEN` (as a Worker secret), and
`LOCAL_MODEL_ID`, and the runtime health endpoint confirms the configured model.
There is no paid hosted-model fallback.
