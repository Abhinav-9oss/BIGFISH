# BIGFISH Browser Execution Runtime

A separate Playwright-powered browser service for BIGFISH. It provides isolated ephemeral browser sessions, public-web navigation, visible-link following, GET-only search, bounded mouse/keyboard input, DOM inspection, and viewport screenshots. It supports manually controlled page interaction, but does not expose a generic CDP endpoint, download files, or persist browser state beyond the session lifetime.

## Run locally

- Node.js 20+
- Install dependencies with `npm install` from the repository root.
- Install Chromium with `npx playwright install --with-deps chromium`.
- Set `BROWSER_RUNTIME_TOKEN` to a random secret of at least 32 characters.
- Start with `npm run start --workspace @bigfish/browser-runtime`.

The service listens on port 8790 by default. Every endpoint, including health, requires `Authorization: Bearer <BROWSER_RUNTIME_TOKEN>`.

## API

- `POST /v1/sessions` — create an isolated, ephemeral browser session.
- `POST /v1/navigate` — navigate a session to a public HTTP(S) URL and return a bounded DOM snapshot.
- `POST /v1/inspect` — return the current page's title, URL, headings, visible text, links, buttons, and input metadata.
- `POST /v1/follow-link` — navigate to a visible anchor's public HTTP(S) href by its snapshot index; it does not execute page click handlers.
- `POST /v1/search` — use a visible search input only when its enclosing form uses GET; POST forms are rejected.
- `POST /v1/input` — perform one bounded `click`, `text`, `key`, or `scroll` action in the active page and return a fresh DOM snapshot. Click coordinates are limited to the 1280×800 viewport; text is capped at 2,000 characters; keys are allowlisted; scroll deltas are capped.
- `POST /v1/screenshot` — return a viewport PNG.
- `DELETE /v1/sessions/{sessionId}` — close a session and discard its context.
- `GET /health` — authenticated readiness and capacity information.

JSON request bodies are capped at 64 KiB. At most four sessions can exist per process; the default is two. Capacity is reserved before asynchronous context creation so concurrent requests cannot exceed the limit. Browser operations within one session are serialized; overlapping requests receive `409 SESSION_BUSY` rather than racing the same page. Sessions expire after ten minutes of inactivity and have a hard absolute lifetime of fifteen minutes; activity cannot extend the hard limit. Contexts are isolated and do not persist cookies, local storage, or downloads.

## Network and data safeguards

- Only HTTP and HTTPS navigation is accepted.
- Loopback, private, link-local, multicast, reserved IPv4/IPv6 ranges, and local/internal hostnames are blocked. Every browser request and redirect is checked again before it is sent.
- Downloads are disabled and cancelled; service workers are blocked. WebSocket connections are allowed only after the same public-address validation as HTTP(S) requests, which supports modern real-time sites without opening access to private networks.
- DOM snapshots never collect input values, including passwords and other form contents. Snapshot metadata and total response size are bounded, and inspection has a five-second deadline.
- The service does not expose a generic proxy, arbitrary JavaScript evaluation, filesystem, shell, or CDP endpoint. Input actions are explicit and bounded; typed text is not included in logs or DOM snapshots.
- Use HTTPS/Tunnel between BIGFISH's control plane and this service. Do not expose port 8790 directly to the public internet. The only sandbox exception is an explicit test-mode flag used by CI against a local fixture; production always launches Chromium with sandboxing enabled.

DNS checks reduce SSRF risk but cannot provide a formal network boundary against all DNS rebinding or browser/network-stack edge cases. Run as the non-root `pwuser` account with Chromium sandboxing enabled (never add `--no-sandbox`). Use the Playwright-recommended seccomp profile and `--ipc=host` when running the container, plus outbound egress controls that deny private, loopback, link-local, and cloud metadata ranges. Treat the runtime as an untrusted browsing sandbox and keep it isolated from internal services.

## Current milestone boundary

This is the browser execution foundation, not complete TinyFish parity. Agent orchestration integration, explicit interaction policies, durable session checkpoints, visual reasoning, and end-to-end agent workflows remain subsequent milestones. The NEXUS desktop now provides an in-app remote-browser window with screenshot refresh, mouse clicks, keyboard text/keys, paste text, common in-page shortcuts (select all, undo/redo, word navigation and reverse tab), and scrolling. Paste is forwarded only after the user explicitly pastes into the focused viewport; remote copy/cut shortcuts are not exposed because clipboard synchronization is not implemented. It is screenshot-polling rather than low-latency video streaming, and remote audio is not streamed yet; video-heavy sites therefore have limited playback usefulness until the media-streaming milestone. Sessions remain temporary and are not restored after expiry. Login and site interactions must be manually initiated by the user; platform restrictions and browser security controls are not bypassed.



## Zero-cost cloud-hosting decision

Cloudflare Browser Run was evaluated as a Docker-free host for NEXUS. It is not selected as the default always-on runtime under the current $0 constraint:

- The Workers Free plan includes 10 minutes of browser usage per day, which is not enough for a normal interactive desktop session.
- Browser Run sessions are identified as automated browsers; changing the user agent does not remove that identification. Social websites may therefore restrict sign-in or features.
- Live View provides real-time remote interaction, but it is a hosted Cloudflare interface. It must not be assumed to be embeddable inside NEXUS without a separate browser/CSP verification.
- Usage beyond included plan allowances can incur charges. Do not upgrade plans, create paid resources, or enable an uncapped provider without explicit approval.
- Render Free can deploy Docker services without a card, but its free web-service allocation is only 512 MB RAM and 0.1 CPU. It also has 750 instance hours per workspace each month and spins down after 15 minutes without inbound traffic. That is a poor fit for a Chromium browser serving media-heavy social sites; keep it as a possible smoke-test host, not the default runtime.
- Koyeb Free has the same 512 MB RAM / 0.1 vCPU class and scales to zero after one hour of inactivity, so it does not solve the resource or availability problem.
- Northflank's Sandbox offers up to $20/month of included resources and always-on services, but requires a valid payment method. It is excluded from the strict no-payment-method baseline.

Official references:
- https://developers.cloudflare.com/browser-run/limits/
- https://developers.cloudflare.com/browser-run/pricing/
- https://developers.cloudflare.com/browser-run/playwright/
- https://developers.cloudflare.com/browser-run/features/live-view/
- https://render.com/docs/free
- https://render.com/docs/compute-plans
- https://www.koyeb.com/docs/reference/instances
- https://www.koyeb.com/docs/run-and-scale/scale-to-zero
- https://northflank.com/pricing

Keep the existing browser-runtime HTTP contract provider-neutral. A future $0 provider must demonstrate persistent Chromium support, WebSocket connectivity, session isolation, safe outbound-network controls, reliable uptime without forced idle suspension, and no paid usage after its free allowance. Do not treat free trials or temporary credits as a durable hosting solution.

## BIGFISH API integration

The Cloudflare Worker exposes authenticated workspace-scoped endpoints:

- `POST /v1/browser/sessions`
- `POST /v1/browser/sessions/{id}/navigate` with `{"url":"https://example.com"}`
- `POST /v1/browser/sessions/{id}/inspect`
- `POST /v1/browser/sessions/{id}/follow-link` with `{"index":0}`
- `POST /v1/browser/sessions/{id}/search` with `{"query":"search terms"}`; only GET forms are allowed
- `POST /v1/browser/sessions/{id}/input` with a bounded `click`, `text`, `key`, or `scroll` action
- `POST /v1/browser/sessions/{id}/screenshot` (returns PNG bytes)
- `POST /v1/browser/sessions/{id}/close`

The Worker stores a private mapping between the public session ID and the runtime session ID in D1. The mapping is bound to the AUTHCORE user and workspace; one user cannot access another user's session. Only workspace owners/admins can currently use these endpoints.

To connect a separately hosted runtime, configure the Worker-side `BROWSER_RUNTIME_URL` (HTTPS endpoint) and `BROWSER_RUNTIME_TOKEN` (same secret configured as `BROWSER_RUNTIME_TOKEN` on the browser service). Use Cloudflare secrets or the dashboard; never commit the token. Apply the additive browser-session D1 migration through the normal staging process before enabling the endpoints.

No production URL, secret, tunnel or migration is configured or applied by this pull request. To self-host the browser service with the runtime stack, set `BROWSER_RUNTIME_TOKEN` in `.env`, then start the `browser-runtime` Compose service. Compose forwards `BROWSER_PROVIDER` (default `local`) and `BROWSER_RUNTIME_CDP_URL` (blank by default) into the container. For a hosted CDP connection, store the provider-issued `wss://` endpoint in the private `.env` file as `BROWSER_RUNTIME_CDP_URL` and set `BROWSER_PROVIDER=remote-cdp`; never put the endpoint in source control. Configure a Cloudflare Tunnel public hostname to route to `http://browser-runtime:8790`. Then set Worker secrets `BROWSER_RUNTIME_URL` and `BROWSER_RUNTIME_TOKEN`. The NEXUS browser remains unavailable until those steps are completed.

## Provider connection adapter

The runtime now separates its HTTP/session policy from the Chromium connection. Select the connection with environment variables:

- `BROWSER_PROVIDER=local` (default) launches the bundled Playwright Chromium process with sandboxing enabled.
- `BROWSER_PROVIDER=remote-cdp` connects to an already-provisioned Chromium session through Playwright CDP. Set `BROWSER_RUNTIME_CDP_URL` to the provider-issued **secure `wss://` endpoint**. Treat the full URL as a secret because providers may include an API credential in its query string.
- Unknown provider names, missing endpoints, insecure WebSocket schemes, URL credentials, and URL fragments fail closed before the runtime starts.
- The runtime logs only the selected provider name, never the configured endpoint.
- The runtime continues to create a fresh Playwright browser context for each NEXUS session. Keep `BROWSER_MAX_SESSIONS` within the concurrency allowed by the selected provider.
- In `remote-cdp` mode, the provider session must already exist and remain available. This adapter does not create, renew, or terminate provider-side sessions; runtime shutdown closes NEXUS-created contexts and disconnects the Playwright client.
- If the connected Chromium browser disconnects, the runtime marks itself unready, rejects new sessions with `503`, and closes all NEXUS session contexts. It never silently reuses stale NEXUS session IDs. Generic `remote-cdp` still requires a fresh provider-issued endpoint; the provider-specific `cloudflare-browser-run` adapter provisions a new session and retries with bounded backoff. Initial provider outages also leave the HTTP service running but unready while bounded-delay retries continue, rather than crashing into a tight container restart loop.

The adapter is provider-neutral at the connection boundary; `remote-cdp` is a generic protocol mode, not a hard dependency on one vendor. No provider URL, API key, account, or hosted session is configured by this change. Local mode remains the default and does not require cloud credentials.


## Cloudflare Browser Run provider — session provisioning and lifecycle

An optional provider-specific adapter is available with `BROWSER_PROVIDER=cloudflare-browser-run`. It is not the default and is intended for integration testing or short demonstrations under the free-tier constraints.

Configuration (private runtime environment only):

- `CLOUDFLARE_ACCOUNT_ID`: the 32-character Cloudflare account ID.
- `CLOUDFLARE_API_TOKEN`: a Cloudflare API token scoped to **Browser Rendering - Edit**. Never commit it or print it in logs.
- `BROWSER_RUNTIME_CLOUDFLARE_KEEP_ALIVE_MS`: provider inactivity window from 10,000 to 1,200,000 ms; defaults to 600,000 ms (10 minutes).

Lifecycle implemented from Cloudflare's documented HTTP/CDP API:

1. Runtime startup sends `POST /accounts/{account_id}/browser-run/devtools/browser?keep_alive={ms}` with Bearer authentication.
2. The response's session ID and WebSocket endpoint are validated against the expected Cloudflare API origin, account, and session path before connecting.
3. Playwright connects over CDP with the API token in the Authorization header. Provider credentials and returned endpoints are never logged or returned to NEXUS.
4. Normal browser operations are CDP activity and keep the provider's inactivity window alive. Cloudflare documents `keep_alive` as an inactivity timeout, not a separate renewable lease API; the supported maximum is 20 minutes.
5. On runtime shutdown, the adapter closes the Playwright browser and calls `DELETE /devtools/browser/{session_id}`. A provider session already closed is treated as cleaned up; transient deletion failures remain retryable.
6. If the browser unexpectedly disconnects, all NEXUS contexts are invalidated, the runtime becomes unready, and it makes up to five bounded-backoff attempts to provision a fresh provider session. Old NEXUS session IDs are never revived.

**Free-tier suitability warning:** Cloudflare currently documents Workers Free limits of 10 browser minutes per day, three concurrent browser sessions, one new browser instance every 20 seconds, and a 60-second inactivity timeout extendable to 20 minutes. Browser time is an account-level daily quota, not ten minutes per NEXUS user. This is not sufficient for an always-on Cloud PC. The adapter therefore remains opt-in; local mode stays the default, and this PR does not enable a paid plan, create provider resources, or deploy credentials.

Official API references:
- https://developers.cloudflare.com/browser-run/cdp/session-management/
- https://developers.cloudflare.com/browser-run/cdp/playwright/
- https://developers.cloudflare.com/browser-run/limits/
- https://developers.cloudflare.com/browser-run/pricing/

Automated tests cover session creation, direct and enveloped responses, secure endpoint validation, credential redaction, CDP connection, failure cleanup, idempotent termination, already-closed sessions, and provider selection. Tests use mocked HTTP/CDP interfaces and do not consume account browser minutes.


### Live provider smoke test

After setting `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (scoped to Browser Rendering - Edit), and `BROWSER_PROVIDER=cloudflare-browser-run` in the private root `.env`, run:

```sh
docker compose -f docker-compose.runtime.yml run --rm browser-runtime npm run smoke:provider
```

The smoke test provisions one short-lived Browser Run session, connects Playwright over CDP, opens `https://example.com`, verifies the page title, takes a screenshot, closes the context, and explicitly deletes the provider session. It prints only non-secret test results. It consumes a small amount of the account's Browser Run daily quota; do not run it repeatedly. This is the required live handshake check before enabling the provider in the deployed runtime.
