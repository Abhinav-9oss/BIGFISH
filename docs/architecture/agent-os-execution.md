# BIGFISH Agent OS — local execution architecture

## Execution boundary

All model inference runs on the user's active browser device. The Qwen3 model runs in a Web Worker with WebGPU preferred and WASM fallback. The API is a control plane for authentication, workspace policy, task records, leases, schedule records and result persistence; it does not execute models or browser automation.

No hosted model endpoint, Cloudflare Cron dispatcher, remote Ollama bridge, remote Playwright service or volunteer compute node is part of the active execution path. If the local browser runtime is offline, tasks stay queued.

## Agent-to-agent delegation

A manager agent may delegate only to active agents whose `configuration_json.managerAgentId` points to that manager. The model must return the explicit JSON envelope `{ "content": "...", "delegations": [{ "agentId": "...", "title": "...", "instructions": "..." }] }`. The engine accepts at most three subtasks per result, validates targets against direct reports, limits instructions to 8,000 characters, and caps delegation depth at three. D1 verifies the target is still active and uses a unique parent/delegation key to make retries idempotent.

Delegation is disabled per agent unless an owner/admin enables it. A child task is stored with its parent and delegating agent IDs; it executes through the same leased browser-local task queue and records task events.

## Recurring schedules

Owners/admins can create recurring tasks for active agents with scheduling permission. Intervals are bounded from 5 minutes to 7 days. The local browser runtime calls the authenticated `POST /v1/schedules/dispatch-due` endpoint at most once every 30 seconds while running. The endpoint materializes at most ten due schedules for the caller's workspace, using parameterized SQL and conditional updates to avoid duplicate schedule runs. Paused schedules do not enqueue work.

The schedule clock is not an always-on service. If BIGFISH is closed or the device sleeps, due schedules are materialized after the user starts the local runtime again. No remote Cron trigger runs tasks.

## Permissions and concurrency

Each agent stores:
- `managerAgentId`: its direct manager.
- `allowDelegation`: permission to create bounded subtasks for direct reports.
- `allowScheduling`: permission to receive recurring schedules.
- `maxConcurrency`: maximum simultaneous leased tasks (1–5).

Only workspace owners/admins can change these settings. Policy changes are recorded in the workspace audit log. Task claiming enforces per-agent concurrency in the D1 claim statement. No arbitrary shell, filesystem, browser, form-submission or external action tools are granted by the local model runtime.

## Recovery and monitoring

Tasks use atomic D1 claims with 90-second leases. Expired leases are reclaimed; attempts are bounded by each task's `max_attempts`; retries use backoff; exhausted tasks become failed. The browser runtime renews leases while a task is executing. Task lifecycle and schedule triggers are written to `task_events`. Local checkpoint metadata contains only bounded task identifiers/title/time/state; prompts, results and credentials are not stored in localStorage.

## Browser automation

Remote Playwright/Chromium execution is disabled in local-only mode. The model is explicitly told not to issue browser actions. Tasks that require current web research must report the missing capability honestly. A future browser extension or user-device bridge may provide local browser control, but it must have explicit permissions, safe URL validation, read-only defaults and its own security review.
