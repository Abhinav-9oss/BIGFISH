# Shared Checkpoint SDK and Workflow Recovery Engine

## Architecture
`@bigfish/checkpoint-sdk` is platform-neutral and reusable by API, intelligence, browser, terminal and future runtime packages. It owns versioned manifests, adapter contracts, safe JSON serialization, workflow recovery, and AI-context capture. Runtime-specific persistence is injected through `CheckpointStore`.

## Execution contract
- A worker claims a task with a monotonically increasing `lease_generation` fencing token.
- Every checkpoint append and task completion verifies task ID, workspace, worker lease ID, fencing token, running state and unexpired lease in the same SQL write predicate.
- The task checkpoint log is append-only, sequence-numbered and idempotent.
- Each completed workflow step stores its output before the next step begins.
- Recovery loads the latest verified workflow snapshot and skips completed steps.
- Repeating a checkpoint key with identical payload is a replay; different content under the same key is rejected.
- A stale worker cannot renew, checkpoint, delegate or complete after lease expiry or a newer claim.

## Adapter boundaries
Workflow checkpoints store workflow ID/version, completed step IDs, structured outputs and portable context. AI-context checkpoints store user-visible messages, tool outputs, model identifiers and structured state. Bearer strings and common API-key patterns are redacted; credential-like object keys are rejected by the shared serializer. Hidden chain-of-thought, provider-private state and generic model KV caches are never stored.

Browser/terminal adapters can implement the same contract later. This does not freeze JS stack frames, open sockets, OS processes or browser memory.

## D1 persistence
Migration `0006_workflow_recovery_and_fencing.sql` adds a monotonic task fencing token and task-scoped checkpoint journal. Checkpoints remain separate from shadow-environment checkpoints so agent tasks do not need a fake browser environment.

## Recovery semantics
Execution is at-least-once at the worker boundary. Checkpointed step outputs prevent completed pure/model steps from running again after a crash. External side effects must use idempotency keys or explicit reconciliation; no general exactly-once guarantee is claimed.

## Cost and rollout
No paid provider, new infrastructure, browser host or production deployment is enabled. The engine uses the existing D1 database and the already configured worker runtime. Production migration and deployment remain a separate reviewed action.
