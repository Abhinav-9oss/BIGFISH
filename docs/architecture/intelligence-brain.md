# Independent intelligence brain

## Design

BIGFISH owns the control plane. Model vendors are replaceable execution providers, not the platform's identity. The intelligence layer is split into:

1. Request normalization — validate messages, task type, token limits and user/workspace context.
2. Policy engine — permissions, privacy mode, provider allowlists, content rules and spend limits.
3. Model router — choose a local or platform-managed provider based on capabilities, health, price and policy.
4. Context assembly — authorized workspace memory and relevant project information.
5. Execution adapters — provider-specific implementations behind a common interface.
6. Response handling — validate output, record usage, audit tool calls and return a normalized response.

## No user-supplied provider keys

The browser sends a BIGFISH session token only. It never receives provider credentials. External provider adapters use credentials held by the platform operator in server-side secret storage. A user can select an allowed model or mode without configuring a vendor account.

This does not make third-party inference unlimited or automatically free. BIGFISH must enforce a maximum cost per request, daily workspace limits, provider quotas and a kill switch before enabling a paid route.

## Local and external routing

- Local mode: use an available local runtime only; fail clearly if it is offline.
- External mode: use allowed platform-managed providers only.
- Automatic mode: prefer local inference when a suitable model is available, then use an approved managed provider.
- Never route to a provider that requires a user API key.
- Never fall back to a model with unknown pricing when a budget ceiling is active.

## Current implementation boundary

The provider-neutral router, route eligibility checks, cost estimation, agent tool permission contracts and memory interfaces are defined in packages/intelligence. Cloudflare Workers AI, OpenAI-compatible and Anthropic adapters are implemented with server-managed credentials. A health-checked local runtime adapter is also implemented. Concrete provider credentials, local runtime deployment, live model calls and agent workers remain disabled until their runtime and budget controls are configured.
