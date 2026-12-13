# BIGFISH browser, terminal and runtime checkpoint adapters

The shared checkpoint SDK now exposes versioned logical-state adapters for browser sessions, terminal sessions and local runtime metadata.

## Browser

The browser execution checkpoint store uses `BrowserCheckpointAdapter` to normalize the portable task state before writing it to IndexedDB and to validate/restore that state when the BIGFISH tab opens again. The existing lease token remains in the legacy local execution record because the current browser task API still uses it to complete a result; it is not included in the portable adapter payload. Server-side D1 task leases and workflow checkpoints remain authoritative. IndexedDB is a best-effort local cache and can be evicted.

## Terminal

`TerminalCheckpointAdapter` persists only logical session metadata: session ID, working directory, shell kind, last command ID/exit code, a bounded output tail and interrupted flag. It deliberately does not capture process memory, environment variables, shell history secrets, credentials, or open file descriptors. BIGFISH currently has no interactive terminal executor or terminal UI in this repository, so this adapter is the shared integration contract; wiring it into an actual terminal host is a follow-on integration, not a claim that a terminal host already exists.

## Runtime

`RuntimeCheckpointAdapter` stores runtime identity/version, available model IDs, queued task IDs and a status marker. It does not snapshot Ollama/model memory or imply that an offline process can be resumed. The runtime must restart normally, then reload durable queued tasks and model configuration.

## Chromebook stop/resume expectations

- A normal tab close may trigger best-effort local cleanup, but a power-off can happen without any shutdown callback.
- Recovery must rely on D1 task records, expiring leases, fenced worker generations and idempotent step checkpoints.
- On the next Chromebook session, the browser worker registers again and claims eligible queued work.
- A task interrupted during inference may be retried; a result already durably checkpointed can be reused where the workflow journal supports it.
- Do not expect browser tabs, terminal processes, open sockets, WebGPU allocations or model KV cache to survive device shutdown.

The CI suite tests adapter serialization and restoration. A real Chromebook power-off/restart test still needs to be run on the physical device.
