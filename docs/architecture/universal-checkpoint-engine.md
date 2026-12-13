# BIGFISH Universal Checkpoint Engine

## Purpose
Persist portable descriptions of work rather than pretending arbitrary process memory can be frozen. Adapters own capture, validation and restoration for their runtime.

## Implemented foundation
- Versioned manifests: schema, engine and adapter versions, task/step IDs, sequence, parent, compatibility metadata and SHA-256 digest.
- Adapter contract types for workflow, agent, AI context, browser, terminal, script, file and runtime state.
- Authenticated, workspace- and owner-scoped checkpoint persistence under a shadow environment.
- Optimistic append-only sequence checks: concurrent writers conflict instead of overwriting newer snapshots.
- Idempotency keys make retries safe; reusing a key with different content is rejected.
- Read-time SHA-256 verification before returning payloads.
- JSON-only payloads, depth/size bounds and credential-like key rejection.
- 500 checkpoint limit per environment; 48 KiB per checkpoint. Large artifacts must be stored separately with references.

## API
All endpoints require a verified BIGFISH bearer session and check both workspace and owner ownership.
- POST /v1/shadow/environments/:environmentId/checkpoints
- GET /v1/shadow/environments/:environmentId/checkpoints?limit=50
- GET /v1/shadow/environments/:environmentId/checkpoints/:checkpointId

POST requires adapterType, adapterVersion, idempotencyKey, expectedLatestSequence, payload and optional taskId, stepId and compatibility metadata. The first sequence expects expectedLatestSequence=0.

## Adapter boundaries
- Workflow: DAG, step IDs/status and outputs; not running callbacks or stack frames.
- Agent: role/config version and structured progress; not hidden model internals.
- AI context: user-visible messages, tool results, structured state and model configuration; not hidden chain-of-thought or generic KV cache.
- Browser: URLs, tab metadata and safe task state; never cookies, auth secrets, sockets or arbitrary page memory.
- Terminal: workspace files, command history and exit codes; not OS process memory or open descriptors.
- Script: source/version/hash, inputs and completed outputs; not JS/Python stack frames.
- File: content-addressed artifact references and digests; large binary data stays outside D1.
- Runtime: runtime/model IDs, feature requirements and resource profile; not exact hardware state.

## Recovery protocol
1. Load newest snapshot and verify SHA-256.
2. Check schema, engine major version, adapter type/version and runtime compatibility.
3. Validate required artifacts/features.
4. Restore portable logical state; recreate sessions/processes where supported.
5. Resume from the first incomplete idempotent step.
6. Reconcile external side effects before retrying non-idempotent operations.

This milestone implements durable storage and integrity checks, not a live browser/terminal host or universal process restore. Exact model KV-cache resume requires a specific inference runtime to expose a supported snapshot API.

## Cost and security
No paid provider, new infrastructure, volunteer execution or production rollout is enabled. Existing D1 stores bounded metadata and small JSON snapshots. No credentials or browser cookies are stored. Unlimited free compute/storage is not promised.

## Next slices
1. Workflow and AI-context adapter implementations with step-level task journal integration.
2. Content-addressed artifact references, quotas and retention.
3. Fenced worker/environment leases to prevent expired workers committing after replacement.
4. Browser and terminal adapters after isolated hosts and capability boundaries are verified.
5. Crash-injection and authenticated D1 integration tests, followed by Chromebook verification.
