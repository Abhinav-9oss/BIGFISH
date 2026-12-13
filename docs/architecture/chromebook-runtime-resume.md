# Chromebook runtime: stop, checkpoint and resume

## Goal

The browser runtime is local-first. When the Chromebook or BIGFISH tab stops, local inference stops too. When the user opens BIGFISH again, the browser can restore the runtime preference and start the local model again.

This is resume after restart, not background execution while the Chromebook is off.

## What is persisted

- Auto-resume preference and selected inference device (WebGPU or WASM).
- A small interruption marker containing the current task ID, title and start time.
- Model files may remain in browser-managed Cache Storage or IndexedDB used by the model runtime, subject to browser storage eviction and user clearing site data.

The browser does not persist authentication tokens, passwords, task prompts, model outputs or arbitrary website data in the runtime checkpoint. Task inputs, results, events and retry state remain in the authenticated BIGFISH D1 task store.

## Recovery sequence

1. A task is claimed with a time-limited D1 lease.
2. The browser records a local checkpoint marker for observability.
3. On tab close or device shutdown, the browser worker stops. A pagehide event marks the checkpoint interrupted on a best-effort basis.
4. The D1 lease eventually expires. The existing task store returns the task to the queue with its bounded retry policy.
5. On the next BIGFISH visit, if auto-resume was enabled, the browser reloads the saved runtime preference and loads the local model.
6. The browser runtime polls the durable queue and claims the recovered task when its lease is available.

A browser cannot guarantee that asynchronous cleanup runs during power loss. Correctness therefore relies on D1 lease expiry and idempotent task recovery, not on a shutdown callback. Recovery is currently task-level: an interrupted generation is retried from the beginning of that task after the lease expires. It does not restore the model internal KV cache or continue at the exact token/instruction inside a generation. Fine-grained step checkpoints require tasks to be split into independently persisted steps.

## User controls

Auto-resume is opt-in and can be disabled at any time. It starts local inference only after the user has authenticated and opened the BIGFISH workspace. It does not silently start a remote service.

## Limits

- No local computation runs while the Chromebook is off, asleep, or the runtime tab is closed.
- The current browser model runtime is not a general-purpose Linux terminal and does not provide arbitrary shell access.
- Browser storage can be evicted. Durable task state remains on the server, but the model may need to download again.
- A task interrupted during an external side effect must be designed to be idempotent before automatic retry. The current browser agent has no filesystem, shell, or external browsing tools, reducing this risk.
- A school-managed Chromebook may restrict WebGPU, background tabs, storage quotas or service workers. Use the WASM fallback where supported.

## Verification checklist

- Enable auto-resume, close the BIGFISH tab, reopen and authenticate: local model should start automatically.
- Disable auto-resume and reopen: runtime must remain stopped.
- Interrupt a claimed task: its lease must expire and the durable task queue must make it eligible for bounded retry.
- Confirm local storage contains only settings and checkpoint metadata, never auth credentials or task content.
- Test WebGPU and WASM independently on the target Chromebook.
