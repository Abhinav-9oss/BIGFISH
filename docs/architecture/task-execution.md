# Task and agent execution architecture

## Agent lifecycle

Agents are workspace-scoped records. New agents start as drafts. Workspace owners and admins can activate or pause an agent. The execution engine refuses to run draft or paused agents.

## Task lifecycle

Tasks are persisted in D1 with:
- queued, running, succeeded, failed and cancelled states
- attempt counters and a bounded retry count
- scheduled retry timestamps
- worker leases and lease expiry
- last error codes
- an append-only task event history

The D1 task store claims work with a conditional update and a unique lease ID. A worker can complete or fail only the task lease it owns. Expired leases are returned to the queue. Failed attempts use bounded backoff; owners can cancel queued tasks or retry failed tasks.

## Agent execution engine

The provider-neutral engine:
1. Claims a task lease.
2. Confirms the task belongs to the requested workspace.
3. Requires an assigned, active agent.
4. Validates the task input.
5. Builds a role-specific prompt.
6. Calls the independent intelligence orchestrator.
7. Records the result and usage, or schedules a bounded retry.

The initial engine is text-only. Tool execution remains deny-by-default; each tool will require an explicit grant and, where consequential, user approval.

## Current boundary

Task and agent APIs, lifecycle controls, D1 task leases, retries, event history and the provider-neutral agent engine are implemented. The queue consumer is not deployed, and live inference is disabled until a provider is configured and a workspace budget is explicitly enabled. Tasks therefore remain queued in the current production environment.
