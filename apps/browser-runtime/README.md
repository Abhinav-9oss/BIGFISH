# BIGFISH Browser Execution Runtime

A separate Playwright-powered browser service for BIGFISH. The first milestone provides isolated ephemeral browser sessions, public-web navigation, visible-link following, GET-only search, DOM inspection, and viewport screenshots. It does not execute general clicks, type into forms, submit forms, download files, or persist cookies/storage.

## Run locally

- Node.js 20+
- Install dependencies with `npm install` from the repository root.
- Install Chromium with `npx playwright install --with-deps chromium`.
- Set `BROWSER_RUNTIME_TOKEN` to a random secret of at least 32 characters.
- Start with `npm run start --workspace @bigfish/browser-runtime`.

The service listens on port 8790 by default. Every endpoint, including health, requires `Authorization: Bearer <BROWSER_RUNTIME_TOKEN>`.

## Browser provider and CDP modes

The runtime now uses a provider abstraction. The default `BROWSER_RUNTIME_PROVIDER=local` launches local Chromium with the sandbox enabled. `BROWSER_RUNTIME_PROVIDER=cdp` connects to an operator-supplied secure WebSocket CDP endpoint using Playwright's `connectOverCDP`; configure `BROWSER_CDP_ENDPOINT` and `BROWSER_CDP_TOKEN` as server-side secrets.

An optional `BROWSER_RUNTIME_PROVIDER=cloudflare-browser-run` adapter connects through Cloudflare Browser Run's CDP endpoint. It requires `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, and the explicit `CLOUDFLARE_BROWSER_RUN_FREE_PLAN_CONFIRMED=true` guard. The adapter limits a single remote session keep-alive to ten minutes. Cloudflare documents a Workers Free allowance of 10 browser minutes per day and three concurrent browsers; exceeding included usage on paid plans can incur charges. The environment guard is an operator assertion, not an automatic billing-plan check. Verify the account is actually on Workers Free before enabling it, and do not set the guard otherwise. The adapter is not enabled or deployed by this change.

Remote CDP sessions are controlled by the same BIGFISH session ownership, URL validation, request interception, context isolation, and session expiry policies. The direct CDP connection is server-side only; no public debugging endpoint is exposed.

## API

- `POST /v1/sessions` — create an isolated, ephemeral browser session.
- `POST /v1/navigate` — navigate a session to a public HTTP(S) URL and return a bounded DOM snapshot.
- `POST /v1/inspect` — return the current page's title, URL, headings, visible text, links, buttons, input metadata, and a bounded visual layout map with visible-element coordinates and computed-style hints.
- `POST /v1/follow-link` — navigate to a visible anchor's public HTTP(S) href by its snapshot index; it does not execute page click handlers.
- `POST /v1/search` — use a visible search input only when its enclosing form uses GET; POST forms are rejected.
- `POST /v1/screenshot` — return a viewport PNG.
- `DELETE /v1/sessions/{sessionId}` — close a session and discard its context.
- `GET /health` — authenticated readiness and capacity information.

JSON request bodies are capped at 64 KiB. At most four sessions can exist per process; the default is two. Capacity is reserved before asynchronous context creation so concurrent requests cannot exceed the limit. Sessions expire after ten minutes of inactivity and have a hard absolute lifetime of fifteen minutes; activity cannot extend the hard limit. Contexts are isolated and do not persist cookies, local storage, or downloads.

## Network and data safeguards

- Only HTTP and HTTPS navigation is accepted.
- Loopback, private, link-local, multicast, reserved IPv4/IPv6 ranges, and local/internal hostnames are blocked. Every browser request and redirect is checked again before it is sent.
- Downloads are disabled and cancelled; service workers and WebSockets are blocked. Browser-originated network requests are restricted to GET and HEAD; mutating methods and preflight OPTIONS requests are denied, while the runtime's explicit search operation constructs a bounded GET navigation.
- DOM snapshots never collect input values, including passwords and other form contents. Snapshot metadata and total response size are bounded, and inspection has a five-second deadline.
- Visual layout metadata is derived only from visible DOM elements; it includes viewport coordinates, roles, labels and selected computed styles. It does not claim to understand pixels or infer content from images.
- The service does not expose a generic proxy, arbitrary JavaScript evaluation, filesystem, shell, or public CDP endpoint.
- Use HTTPS/Tunnel between BIGFISH's control plane and this service. Do not expose port 8790 directly to the public internet. The only sandbox exception is an explicit test-mode flag used by CI against a local fixture; production always launches Chromium with sandboxing enabled.

Local Chromium is configured to use a loopback-only pinned egress proxy. The proxy resolves A and AAAA records once per request, rejects the entire answer set if any address is non-public, and connects to the selected numeric IP rather than asking the browser/network stack to resolve the hostname again. HTTPS uses CONNECT tunneling, so the browser retains the original hostname for TLS SNI and certificate validation. Redirects and subresources must pass through the proxy again. QUIC is disabled and non-proxied WebRTC UDP is disabled; Chromium proxy bypass for loopback is explicitly removed.

The proxy is defense-in-depth, not by itself a complete network boundary: a browser process that can open arbitrary direct sockets could bypass an application proxy. Production local-runtime hosting must additionally enforce container/network-namespace egress rules that allow the browser to reach only the local proxy and required control-plane endpoints, while denying direct private, loopback, link-local, and metadata access. The production local provider therefore refuses to start unless `BROWSER_RUNTIME_EGRESS_ISOLATION_CONFIRMED=true` is set after the operator has independently verified those host-level rules. This is an explicit operator attestation, not automatic detection or enforcement; setting it without the actual network policy does not make the runtime isolated.

Remote CDP providers do not use this local proxy because Chromium runs on a separate host. The remote browser host must enforce an equivalent egress boundary itself. Production CDP and Cloudflare Browser Run therefore also refuse to start unless `BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED=true` is set after the operator has independently verified provider-host egress controls. This is an operator attestation, not automatic detection or enforcement; setting it without the actual network policy does not make the remote runtime isolated.

Run as the non-root `pwuser` account with Chromium sandboxing enabled (never add `--no-sandbox`). Use the Playwright-recommended seccomp profile and `--ipc=host` when running the container. Treat the runtime as an untrusted browsing sandbox and keep it isolated from internal services.

## Current milestone boundary

This is the browser execution foundation, not complete TinyFish parity. A bounded local Qwen3 Agent OS tool loop now supports navigation, inspection, visible-link following and GET-only search. General click/type/fill actions, confirmation policy for consequential actions, durable session checkpoints, visual reasoning, and production end-to-end verification remain subsequent milestones. Any future side-effecting capability must add policy checks and tests before being enabled.


## BIGFISH API integration

The Cloudflare Worker exposes authenticated workspace-scoped endpoints:

- `POST /v1/browser/sessions`
- `POST /v1/browser/sessions/{id}/navigate` with `{"url":"https://example.com"}`
- `POST /v1/browser/sessions/{id}/inspect`
- `POST /v1/browser/sessions/{id}/follow-link` with `{"index":0}`
- `POST /v1/browser/sessions/{id}/search` with `{"query":"search terms"}`; only GET forms are allowed
- `POST /v1/browser/sessions/{id}/screenshot` (returns PNG bytes)
- `POST /v1/browser/sessions/{id}/close`

The Worker stores a private mapping between the public session ID and the runtime session ID in D1. The mapping is bound to the AUTHCORE user and workspace; one user cannot access another user's session. Only workspace owners/admins can currently use these endpoints.

To connect a separately hosted runtime, configure the Worker-side `BROWSER_RUNTIME_URL` (HTTPS endpoint) and `BROWSER_RUNTIME_TOKEN` (same secret configured as `BROWSER_RUNTIME_TOKEN` on the browser service). Use Cloudflare secrets or the dashboard; never commit the token. Apply the additive browser-session D1 migration through the normal staging process before enabling the endpoints.

No production URL, secret, tunnel or migration is configured or applied by this pull request.


## Isolated Docker deployment (local provider)

A separate deployment topology is provided in the repository root as `docker-compose.browser-runtime.yml`. It places the browser-runtime container on an internal-only network and runs the pinned egress proxy as a separate service attached to that internal network plus a dedicated outbound network. The browser container has no public default route; it must use `BROWSER_EGRESS_PROXY_URL` to reach public HTTP/HTTPS destinations.

Use Docker Compose v2.33.1 or newer. Set `BROWSER_RUNTIME_TOKEN` to a random secret of at least 32 characters. Keep `BROWSER_RUNTIME_EGRESS_ISOLATION_CONFIRMED` unset/false until the hosting provider's host firewall and route-table acceptance checks in `docs/architecture/browser-egress-isolation-runbook.md` have been completed and independently reviewed. The compose network topology blocks direct public egress from the browser container, but it does not replace host/provider firewall rules protecting the proxy container, host gateway, and cloud metadata services.

The compose file does not publish either service port. Attach the authenticated control-plane tunnel to the private browser network using the operator's deployment process. Do not expose port 8790 or proxy port 3128 publicly.
