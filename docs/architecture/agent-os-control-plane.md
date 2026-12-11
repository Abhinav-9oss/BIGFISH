# BIGFISH Agent OS control plane

BIGFISH Agent OS is the native agent-operations layer. It is implemented inside the existing BIGFISH API and workspace UI; Paperclip is an architectural reference only and is not a runtime dependency.

## Current control-plane surface

- Authenticated, workspace-scoped operational snapshot.
- Agent inventory and lifecycle counts.
- Task queue counts for queued, running, succeeded, failed and cancelled work.
- Recent task event history.
- Scheduler configuration visibility.
- Local-runtime configuration visibility without exposing credentials.
- Explicit local-only provider policy and disabled paid fallback.

## Execution and availability boundaries

The Worker cron is configured for a five-minute queue check. A scheduled check is not the same as a continuously running model. Actual inference requires the configured self-hosted local runtime to be online and reachable over HTTPS. If it is absent or unhealthy, BIGFISH leaves tasks queued or retries bounded failures; it does not switch to a paid provider.

The control-plane endpoint requires a valid AUTHCORE session and derives the workspace from the verified subject. It never accepts a caller-supplied workspace ID.

## Next implementation stages

1. Agent organization relationships and delegated task creation.
2. Explicit per-agent concurrency and permission profiles.
3. Lease renewal, execution deadlines and dead-letter inspection.
4. Operator health checks and end-to-end execution tests.
5. Production deployment verification against the actual local runtime.
