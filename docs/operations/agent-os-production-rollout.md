# BIGFISH Agent OS — production rollout and readiness

Last verified: 2026-12-14 (UTC)

## Verified production state

The following facts were checked against the GitHub repository and connected Cloudflare account:

- The `bigfish-api` Worker is deployed and its production entry point is enabled.
- The Worker is bound to the EU D1 database `bigfish-db`.
- D1 migration history contains `0001_agent_os_execution.sql` through `0006_compute_usage_daily.sql`.
- The live database contains the Agent OS tables, including `agent_schedules`, `agent_runtime_heartbeats`, `compute_nodes`, `compute_usage_daily`, `browser_sessions`, and `runtime_checkpoints`.
- The Worker has the `*/5 * * * *` Cron Trigger.
- The production deployment workflow applies D1 migrations before deploying the Worker, then checks the API health, AUTHCORE JWKS, persistence status, CORS preflight, and unauthenticated Agent OS authorization boundary.
- GitHub Actions CI and the production API deployment completed successfully for main commit `2214725af8e8be712612cd929ccf442c60891083`: [CI run](https://github.com/Abhinav-9oss/BIGFISH/actions/runs/49228383435) and [API deployment run](https://github.com/Abhinav-9oss/BIGFISH/actions/runs/49228383384).

These checks establish that the Worker, schema and scheduler are deployed. They do **not** establish that a model runtime or browser service is connected, or that a model-backed task has completed in production.

## Scheduled worker scope

The native scheduled dispatcher requires `WORKER_AGENT_WORKSPACE_ID` and is intentionally limited to exactly one explicitly configured workspace. It fails closed when that scope is absent; it must never infer an owner from queued tasks or reuse one operator-controlled runtime across unrelated workspaces.

The current checked-in `apps/api/wrangler.toml` does not define `WORKER_AGENT_WORKSPACE_ID`, and the visible production Worker settings inspected during this verification did not include it. Confirm and configure the intended workspace scope through the Cloudflare dashboard or deployment configuration before expecting the Cron Trigger to process work.

## Local model runtime prerequisite

BIGFISH intentionally has no automatic paid-model fallback. Model-backed scheduled execution requires an operator-hosted, compatible Ollama runtime and the authenticated bridge in `apps/runtime`, reachable by the Worker over HTTPS.

Required Worker configuration:

- `WORKER_AGENT_WORKSPACE_ID`: the one workspace assigned to this runtime.
- `LOCAL_RUNTIME_URL`: HTTPS URL for the self-hosted runtime bridge.
- `LOCAL_RUNTIME_TOKEN`: bearer token shared with the bridge, stored only as a Worker secret.
- `LOCAL_MODEL_ID`: exact model identifier allowed by the runtime.

The bridge must pass its authenticated `GET /health` check and return the expected model ID before tasks can run. The Worker must be redeployed after configuration changes where required.

No runtime health check or successful live model-backed task was established in this verification. The local runtime requires a separate computer that remains powered on and connected; a Chromebook that is shut down or has its tab closed cannot act as an always-on inference host. Do not describe Agent OS as fully operational until the workspace scope, runtime configuration, health check, and end-to-end task execution are verified.

## Browser execution prerequisite

The browser execution service is a separate Playwright/Chromium service in `apps/browser-runtime`; it is not the model-inference bridge. It requires a separately operated host, HTTPS/Tunnel connectivity, server-side `BROWSER_RUNTIME_URL` and `BROWSER_RUNTIME_TOKEN`, and independently verified host-level egress isolation.

The API currently reports browser runtime readiness from those server-side settings. No live browser-service connection or end-to-end browser task was verified in this rollout. Do not set an egress-isolation attestation unless the corresponding host network policy has actually been installed and independently checked.

## Cost and security guardrails

- Do not enable a paid model provider, paid compute host, or paid browser service without checking the account plan, current pricing and explicit approval.
- Never put runtime tokens in source control, `wrangler.toml`, Vite variables or browser storage.
- Keep all database operations involving user-controlled input parameterized.
- Preserve workspace/user predicates in every persistence query and job boundary.
- Keep paused and revoked compute nodes from being reactivated by heartbeat traffic.
- Keep browser navigation restricted to public HTTP(S) destinations and enforce host-level egress isolation.

## Release gate

Agent OS is production-deployed as a control plane and scheduler, but model-backed execution remains blocked until all of the following are true:

1. The intended `WORKER_AGENT_WORKSPACE_ID` is configured and confirmed.
2. The self-hosted local runtime is reachable over HTTPS with the required credentials.
3. The runtime health check reports the expected model as ready.
4. An authenticated task is claimed, executed, completed and visible in D1 task events.
5. Failure/retry behavior is verified without crossing workspace boundaries.

Browser research remains a separate release gate until its service URL/token, egress isolation and live browser flow are verified.
