# BIGFISH API

Cloudflare Worker API foundation using Hono.

Local development: install Node.js 20+ and npm 10+, run npm install from the repository root, then npm run dev:api.

Before deployment, set ALLOWED_ORIGIN to the exact web-app origin. Configure authentication and durable storage before enabling user-specific routes. Store provider credentials with Worker secrets; never put them in browser code or checked-in files.

Implement account-level quotas, rate limits, spend ceilings, provider timeouts and audit events before enabling external inference. The intelligence request endpoint intentionally returns 503 until those controls exist.
