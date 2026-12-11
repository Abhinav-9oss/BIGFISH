# BIGFISH Agent OS — execution architecture

## Agent-to-agent delegation

A manager agent may delegate only to active agents whose `configuration_json.managerAgentId` points to that manager. The model must return the explicit JSON envelope `{ "content": "...", "delegations": [{ "agentId": "...", "title": "...", "instructions": "..." }] }`. The engine accepts at most three subtasks per result, validates targets against direct reports, limits instructions to 8,000 characters, and caps delegation depth at three. D1 verifies the target is still active and uses a unique parent/delegation key to make retries idempotent.

Delegation is disabled per agent unless an owner/admin enables it. A child task is stored with its parent and delegating agent IDs; it executes through the same leased task queue and records task events.

## Recurring schedules

Owners/admins can create recurring tasks for active agents with scheduling permission. Intervals are bounded from 5 minutes to 7 days. The Worker cron runs every five minutes, materializes at most ten due schedules per tick, and advances the next run from the current time to avoid catch-up bursts after downtime. Paused schedules do not enqueue work. Every materialized task is durable in D1.

## Permissions and concurrency

Each agent stores:
- `managerAgentId`: its direct manager.
- `allowDelegation`: permission to create bounded subtasks for direct reports.
- `allowScheduling`: permission to receive recurring schedules.
- `maxConcurrency`: maximum simultaneous leased tasks (1–5).

Only workspace owners/admins can change these settings. Policy changes are recorded in the workspace audit log. Task claiming enforces per-agent concurrency in the D1 claim statement. No arbitrary shell, filesystem, browser or external action tools are granted by this change; future tools must have their own explicit allowlist and approval policy.

## Recovery and monitoring

Tasks use atomic D1 claims with 90-second leases. Expired leases are reclaimed; attempts are bounded by each task's `max_attempts`; retries use backoff; exhausted tasks become failed. Task lifecycle and schedule triggers are written to `task_events`. Agent OS exposes queue counts, recent events, schedule state and the latest local-runtime heartbeat.

The Worker processes a bounded number of workspaces per five-minute tick. This is a scheduled polling design, not a promise of sub-minute latency or uninterrupted inference.

## Local AI runtime

`apps/runtime` is a small Node.js bridge for a self-hosted Ollama server. It:
- Requires a bearer token of at least 32 characters on health and inference endpoints.
- Restricts model IDs to an operator-configured allowlist.
- Limits request size, output tokens and concurrent inference.
- Proxies only to the private Ollama service on the Docker network.

`docker-compose.runtime.yml` runs Ollama, downloads the configured open model, starts the authenticated bridge, and runs Cloudflare Tunnel. The tunnel token and runtime bearer token live only in a local `.env` file. Configure the Cloudflare Tunnel hostname to route to `http://runtime:8788`, then configure the BIGFISH Worker secrets `LOCAL_RUNTIME_URL`, `LOCAL_RUNTIME_TOKEN`, and `LOCAL_MODEL_ID`.

No paid provider fallback is enabled. If the local model host or tunnel is offline, tasks remain queued or retry according to the bounded policy. A free always-on cloud inference host is not provided: the machine running Ollama must remain powered on and connected to the internet.
