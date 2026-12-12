# BIGFISH Browser Execution Runtime

## Current architecture

BIGFISH now has a dedicated Node.js + Playwright service in `apps/browser-runtime`. It is intentionally separate from `apps/runtime`, which is the local model-inference bridge.

The request path is:

1. A signed-in workspace owner/admin calls the BIGFISH API.
2. The Cloudflare Worker verifies AUTHCORE identity and workspace membership.
3. D1 records a public session ID mapped to a private runtime session ID and binds it to the user and workspace.
4. The Worker calls the browser service over an operator-configured HTTPS endpoint using a separate service token.
5. The browser service owns an isolated Playwright context and Chromium page. Browser startup is abstracted behind local Chromium and remote CDP providers; the optional Cloudflare Browser Run adapter is disabled until a Free-plan account is explicitly confirmed.
6. Navigation, inspection, visible-link following and GET-only search results return through the Worker; the runtime session ID is never exposed to the browser client.
7. The local Qwen3 Agent OS worker can request these read-only tools through a bounded six-step JSON tool loop; browser sessions are created lazily and closed on task completion, failure or unmount.

## Runtime boundaries

- One isolated browser context per session.
- Maximum two active sessions per workspace user at the API boundary; runtime capacity is independently bounded.
- Sessions expire after ten minutes of inactivity and have a hard absolute lifetime of fifteen minutes; activity cannot extend the hard limit.
- Only HTTP(S) destinations on standard ports are accepted.
- Loopback, private, link-local, reserved, multicast and local/internal host targets are blocked; every browser request and redirect is checked.
- Downloads, service workers, and WebSockets are disabled; popups are closed.
- DOM inspection returns bounded visible text and element metadata. It deliberately omits input values.
- Visual layout maps include viewport size, scroll offset, visible element bounds, semantic roles, text labels, and selected computed styles. This is structured geometry, not pixel-level vision reasoning.
- No arbitrary JavaScript evaluation, generic proxy, shell, filesystem, public CDP endpoint, or general click/type/submit action endpoint is exposed. The only page actions are safe visible-link navigation and GET-only search.

DNS validation is a defence-in-depth check, not a substitute for network isolation. The browser host must also enforce outbound egress rules that block private, loopback, link-local and cloud metadata ranges.

## API surface

- `POST /v1/browser/sessions`
- `POST /v1/browser/sessions/{id}/navigate`
- `POST /v1/browser/sessions/{id}/inspect`
- `POST /v1/browser/sessions/{id}/follow-link`
- `POST /v1/browser/sessions/{id}/search` (GET forms only)
- `POST /v1/browser/sessions/{id}/screenshot`
- `POST /v1/browser/sessions/{id}/close`

The API requires a verified AUTHCORE session and an owner/admin workspace role. Runtime credentials are server-side configuration only.

## Capability status

Implemented in this milestone:
- Real Chromium startup and isolated sessions.
- Public website navigation.
- Visible-link following without executing click handlers.
- GET-only search through visible search forms.
- DOM/visible-text understanding.
- Viewport screenshots.
- Bounded visual layout maps for visible headings, links, controls, and images, including coordinates and computed-style hints.
- Local task checkpoints in browser IndexedDB, bounded to 64 KiB and 24 hours, with last-URL restoration after a local runtime restart.

### Local checkpoint privacy

Checkpoints are stored in the current browser profile's IndexedDB. They include a bounded recent conversation, which can contain task instructions and text returned by websites, plus the last visited URL and browser-step count. They do not include cookies, form field values, or the remote browser's persistent storage. The checkpoint is not encrypted by the application and is not synchronized to BIGFISH servers or other devices. Do not use recovery on pages containing sensitive information; checkpoints are removed after task completion and rejected after 24 hours.
- Bounded local Qwen3 agent tool loop with navigation, inspection, visible-link following, GET-only search and session cleanup.
- Workspace/user session ownership and expiry.
- SSRF-focused request checks and automated regression tests.

Not implemented yet:
- More advanced autonomous planning and multi-agent long-running task orchestration.
- Safe click/type/fill actions and confirmation policy for consequential actions.
- Pixel-level screenshot interpretation and visual grounding that maps screenshot coordinates to browser elements.
- Live-verified CDP provider behavior and capability fallback across providers.
- Cross-device/cloud-durable checkpoints, persistent browser storage and long-running task orchestration.
- Production runtime hosting, secrets, tunnel routing and end-to-end live verification.

The provider abstraction and Cloudflare Browser Run CDP adapter are implemented but not activated or live-tested. Local checkpoint recovery is implemented, but it is device/browser-profile scoped rather than cloud-synced. Cross-device recovery remains a follow-up. This runtime must not be described as a complete TinyFish-equivalent agent until all remaining capabilities are built and verified.
