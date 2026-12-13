# BIGFISH API

Cloudflare Worker API foundation using Hono.

Local development: install Node.js 20+ and npm 10+, run npm install from the repository root, then npm run dev:api.

Before deployment, set ALLOWED_ORIGIN to the exact web-app origin. Configure authentication and durable storage before enabling user-specific routes. Store provider credentials with Worker secrets; never put them in browser code or checked-in files.

Implement account-level quotas, rate limits, spend ceilings, provider timeouts and audit events before enabling external inference. The intelligence request endpoint intentionally returns 503 until those controls exist.


## Scheduled local runtime scope

The scheduled local-model worker requires `WORKER_AGENT_WORKSPACE_ID` to identify exactly one workspace. Configure this binding in the Worker environment alongside the local runtime URL/model settings. If it is absent, the worker fails closed: it does not enqueue schedules or discover tasks across tenants. The same workspace binding is used by the authenticated outbound-worker API.

Do not put runtime credentials in this file, in `wrangler.toml`, or in browser code. Store `LOCAL_RUNTIME_TOKEN` as a Worker secret. A single global runtime is never treated as capacity for every workspace.
