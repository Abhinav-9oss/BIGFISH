# BIGFISH security baseline

- Keep all provider credentials in server-side secret storage. Never expose them in Vite variables, browser bundles, logs or source control.
- Require verified identity and workspace-scoped authorization before user data, memory, agent or provider routes are enabled.
- Use least-privilege tool permissions and explicit approval for consequential external actions.
- Apply request size limits, schema validation, rate limiting, per-account quotas and spend ceilings.
- Record security-relevant actions in append-only audit events without logging secrets or unnecessary message content.
- Isolate workspaces at every persistence query and job boundary.
- Treat retrieved documents, webpages and tool output as untrusted input.
- Add abuse monitoring, deletion/export controls, retention limits and incident procedures before public launch.
- Fail closed when identity, policy, budget or provider configuration is unavailable.

The initial API exposes health/status only and deliberately disables inference until the security controls are implemented.
