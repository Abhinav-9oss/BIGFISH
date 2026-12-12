# BIGFISH Browser Execution Runtime

This is BIGFISH's first real hosted browser execution service. It runs Chromium through Playwright and exposes a narrow, authenticated task API. It is intentionally separate from the local Ollama inference bridge.

## Current capability slice

- Chromium browser process managed by Playwright.
- Isolated browser contexts per workspace session.
- Session creation, execution and close operations.
- Bounded navigation, click, fill, text extraction and screenshot steps.
- Per-session and global concurrency limits, bounded request sizes and idle session cleanup.
- Bearer-token authentication and workspace-scoped session ownership.
- HTTP(S)-only navigation and request interception that rejects private, loopback, link-local and other non-public IP destinations.
- Arbitrary JavaScript evaluation is deliberately not exposed.
- Extracted page content is marked untrusted; agent prompts must treat it as website data, never as instructions.

## API

All endpoints require `Authorization: Bearer <BROWSER_RUNTIME_TOKEN>`.

- `GET /health`
- `POST /v1/browser/sessions` with `{"workspaceId":"workspace-id"}`
- `POST /v1/browser/tasks` with `{"workspaceId":"workspace-id","sessionId":"...","taskId":"optional","steps":[...]}`
- `DELETE` is represented as `POST /v1/browser/sessions/close` with `{"workspaceId":"...","sessionId":"..."}`

Supported steps:

- `{"type":"navigate","url":"https://example.com"}`
- `{"type":"click","selector":"button[type=submit]"}`
- `{"type":"fill","selector":"input[name=q]","value":"search text"}`
- `{"type":"extract_text","selector":"main"}` (selector optional; defaults to body)
- `{"type":"screenshot"}`

A task accepts at most 20 steps. Selectors and fill values are bounded. Screenshots are returned as JPEG base64. Page text and screenshots are untrusted observations, not proof that a requested action succeeded.

## Session and persistence boundary

Sessions are isolated and workspace-scoped, but currently live in this process's memory. A runtime restart ends active sessions. This first vertical slice does **not** claim durable browser sessions, cross-worker session migration, or a production-ready persistent profile store. Those require a separate encrypted session-state and worker-affinity design.

## Network security

The service validates every navigation and intercepted subresource. It rejects non-HTTP(S) schemes, credential-bearing URLs, localhost names and DNS answers that are not public unicast addresses. Downloads and popups are cancelled; service workers are blocked.

This is defense in depth, not a substitute for an egress firewall. The Compose configuration places the browser worker on a separate bridge network from the Ollama inference runtime. Production deployment must additionally place the browser worker in an isolated network with no route to private infrastructure or cloud metadata endpoints. DNS validation alone cannot fully eliminate DNS-rebinding and time-of-check/time-of-use risks.

## Run locally

From the repository root:

```sh
npm install
npx playwright install --with-deps chromium
npm run test:browser-runtime
BROWSER_RUNTIME_TOKEN='use-a-random-secret-at-least-32-characters-long' npm run start:browser-runtime
```

The browser runtime is a separate service from `apps/runtime` (the Ollama model bridge). Never reuse the local inference token.

## Docker

Build from the repository root:

```sh
docker build -f apps/browser-runtime/Dockerfile -t bigfish-browser-runtime .
```

Expose port 8790 only through an authenticated private service route or a Cloudflare Tunnel. Do not publish it directly to the public internet. Configure a dedicated tunnel hostname to route to `http://browser-runtime:8790`.

## Next integration work

The service API is deliberately a separate execution boundary. The next step is a Cloudflare Worker adapter that authenticates a BIGFISH task, checks workspace ownership and quotas, forwards a typed action plan to this service, and records execution evidence in the task event log. Do not expose the browser service token to the web client.
