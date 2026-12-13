# BIGFISH Hybrid Zero-Cost Compute Architecture

**Status:** Architecture decision record (proposed implementation baseline)  
**Decision:** Hybrid execution plane; local-first, volunteer-opt-in, cloud-coordinated.  
**Cost policy:** Target $0/month. No paid model APIs, automatic upgrades, hidden paid fallbacks, or mandatory rented compute.

## 1. Decision summary

BIGFISH will keep one control plane and one task contract while supporting multiple execution node types:

1. **Browser-local node (primary Chromebook path):** an installable PWA using browser-supported WebGPU where available, with WebAssembly/CPU fallback for small workloads. IndexedDB stores local queue metadata and resumable checkpoints. Browser execution is opportunistic: the browser must be open and the device awake. A service worker is not an always-on compute server.
2. **User-controlled native runtime (optional):** the existing Ollama-based runtime for computers that can run Docker or another supported host process. It remains optional and is not assumed to be available on a managed Chromebook.
3. **Volunteer nodes (later, opt-in):** separately enrolled devices advertise bounded capabilities and accept only explicitly permitted, sandboxed task types. Nodes can disconnect at any time.
4. **Free cloud control plane:** the existing Cloudflare Worker + D1 services coordinate identity, task metadata, leases, policy, usage and synchronization. Cloud infrastructure is coordination, not free unlimited model inference or persistent compute.

The browser, native and volunteer adapters implement the same versioned BIGFISH node protocol. Agent logic, permissions, memory ownership and task lifecycle remain BIGFISH-owned.

## 2. System topology

```text
BIGFISH Web / PWA
  | authenticated task + status APIs
  v
Cloudflare Worker control plane
  | D1: task state, leases, node registry, usage, audit
  | dispatch offers / heartbeats / completion metadata
  v
Node scheduler
  |-- Browser-local node (WebGPU / WASM)
  |-- User-owned Ollama runtime (optional)
  |-- Enrolled volunteer nodes (later)
  |
  +-- No configured eligible node -> task stays queued

Local node storage: IndexedDB (queue cache + checkpoints)
Cloud metadata: D1 (authoritative task state + lease state)
Large private artifacts: local-first; remote sync only with explicit policy
```

## 3. Scheduling policy

The scheduler selects a node only when all checks pass:

- The node is authenticated, enrolled and currently healthy.
- The node advertises the required capability and protocol version.
- The task's data classification and consent policy permit that node.
- The task fits declared memory, model, concurrency and time limits.
- The workspace budget and platform resource ceilings permit execution.

Default priority:

1. Browser-local node owned by the task owner.
2. The owner's explicitly connected native runtime.
3. Explicitly trusted volunteer nodes, only for tasks marked volunteer-eligible.
4. Otherwise remain queued; do not silently switch to a paid provider.

The scheduler must not promise a completion time when no eligible node is online. Tasks are durable and resumable, not guaranteed to execute while every compute node is offline.

## 4. Task classes and privacy

Every task declares a class before scheduling:

- **PRIVATE_LOCAL:** private prompts, personal memory, credentials, private files and workspace-sensitive context. Local owner-controlled nodes only.
- **VOLUNTEER_SAFE:** explicitly reviewed, sanitized and consented work that contains no secrets, private memory, personal data or confidential source material.
- **PUBLIC_BATCH:** public or synthetic inputs suitable for community compute.

Volunteer execution is disabled by default. A task may never become volunteer-eligible merely because local compute is unavailable. The user must explicitly opt in for the task class, and the task must pass a server-side policy check.

Never send auth tokens, provider credentials, raw private memory, or unrestricted workspace context to a volunteer node. Treat volunteer output as untrusted; validate schemas, enforce output limits and retain provenance.

## 5. Node protocol (version 1 target)

Each node has a generated identity and short-lived scoped credentials. The node connects outbound over HTTPS/WebSocket; no inbound router port forwarding is required.

Core messages:

- `node.register`: protocol version, node type, supported task classes, capability summary and consent flags.
- `node.heartbeat`: health, available slots, coarse resource availability and last-seen timestamp.
- `task.offer`: opaque task ID, lease ID, task class, bounded input reference, model/capability requirements and deadline.
- `task.accept` / `task.reject`: explicit node decision.
- `task.progress`: bounded progress and checkpoint reference.
- `task.complete` / `task.fail`: result reference, usage metadata and structured status.
- `node.pause` / `node.revoke`: stop accepting work and revoke future leases.

Credentials must be scoped to one node and revocable. Never put a long-lived node secret in public frontend code or expose it in logs.

## 6. Reliability and recovery

- D1 remains authoritative for task status and lease ownership.
- Every offer has a unique lease ID, expiry and attempt limit.
- A node may checkpoint only against the lease it currently owns.
- Heartbeat loss or lease expiry returns eligible work to the queue.
- Checkpoints are versioned and validated before resume.
- Retry only idempotent task steps automatically; external side effects require explicit approval and idempotency keys.
- Completion is accepted only from the current lease owner.
- Duplicate delivery is expected; execution handlers must be idempotent.
- If no eligible node is online, preserve the queued task and report that it is waiting.

## 7. Browser-local runtime constraints

The PWA is the Chromebook-friendly path, but it is not a magic background computer:

- Inference runs only while the browser/app is open and the device is awake.
- Browser and operating-system scheduling may throttle or suspend background work.
- WebGPU support and usable memory vary by device, browser version and school policy.
- WebAssembly/CPU fallback is for small models and lightweight tasks; performance may be slow.
- Model downloads require storage, bandwidth and a compatible license.
- IndexedDB is a local cache/checkpoint store, not a substitute for the authoritative task record.
- When the app reconnects, it reconciles local checkpoints against the server lease before continuing.

The current Docker/Ollama runtime remains an optional adapter for a separate computer. It is not the Chromebook requirement and must not be described as running after that computer is switched off.

## 8. Resource and cost guardrails

- No paid AI API fallback and no automatic plan upgrade.
- Free cloud quotas are hard limits; pause dispatch when a limit is reached.
- No unlimited compute claims: local devices have finite battery, thermal, memory and bandwidth limits; volunteer capacity is voluntary; free cloud services have quotas and terms.
- Per-node concurrency, task duration, input size, output size and model allowlists are enforced.
- Default browser concurrency is one inference task at a time; adapt only after capability checks.
- User can pause local compute, disable volunteer participation and revoke nodes.
- Avoid background work that drains battery or competes with school/device workloads.

## 9. Security baseline for volunteer compute

Volunteer nodes are not trusted with arbitrary code execution or private data. Before enabling the feature:

- Define a narrow task ABI; do not send shell commands, arbitrary binaries or unrestricted agent tool calls.
- Use sandboxed, capability-limited execution and strict CPU/memory/time/output limits.
- Separate node identity from user identity; use revocable scoped tokens.
- Verify task class, consent, lease and workspace policy server-side.
- Validate and size-limit all returned data; scan artifacts where applicable.
- Add abuse reporting, node reputation/disable controls, audit trails and incident response.
- Complete a threat model and security review before public enrollment.

## 10. Delivery sequence

### Phase A — Architecture and contracts
- Adopt this ADR and define versioned node/task capability contracts.
- Map current D1 task leases and runtime adapter to the common node abstraction.
- Keep production dispatch disabled until compatibility and tests pass.

### Phase B — Browser-local execution
- Build PWA installability and capability detection.
- Add IndexedDB queue/checkpoint adapter.
- Add browser inference adapter with WebGPU detection and a small-model/WASM fallback.
- Add local pause/resume, storage controls and visible device resource limits.
- Verify reconnection, lease expiry and duplicate delivery.

### Phase C — Native runtime adapter
- Keep the existing Ollama HTTP contract.
- Add node registration/heartbeat and scheduler integration without weakening bearer-token security.
- Document that this runtime requires a separate powered-on computer.

### Phase D — Volunteer compute (disabled until security approval)
- Implement explicit enrollment, consent, revocation and task-class restrictions.
- Start with public/synthetic, non-sensitive, bounded batch tasks only.
- Add sandbox and abuse controls before any broader task eligibility.

### Phase E — Operations and cost controls
- Add quota visibility, hard-stop behavior, node health, queue-age metrics and failure recovery.
- Test free-tier exhaustion and verify that the system pauses rather than billing or switching providers.

## 11. Acceptance criteria

The hybrid architecture is not considered implemented until tests demonstrate:

1. A task can be queued while no node is online and remains durable.
2. A browser node can claim, checkpoint and complete a permitted local task.
3. Closing/suspending the browser expires the lease and allows safe resume after reconnect.
4. Two nodes cannot complete the same lease as owner.
5. Private-local tasks are never offered to volunteer nodes.
6. Volunteer participation is off by default and revocation prevents new offers.
7. No paid provider is called when local/volunteer capacity is unavailable.
8. Quota exhaustion pauses dispatch and does not trigger a paid upgrade.
9. Node credentials and private prompts are absent from client bundles and logs.
10. The UI accurately distinguishes queued, running, paused, interrupted and completed tasks.

## 12. Explicit non-goals

- Unlimited compute for free.
- Running inference after all devices are powered off.
- Using strangers' computers without informed opt-in.
- Sending private prompts or memory to volunteer machines.
- Running arbitrary user-supplied code on community nodes.
- Treating a service worker, Cloudflare Worker or free database as an always-on GPU.

## 13. Implementation status (PR #13)

This PR adds the first implementation slice on top of existing BIGFISH Agent OS functionality:

- Browser Agent Runtime and local Qwen3 inference worker already existed before this PR.
- The worker now retries with CPU/WASM if WebGPU model initialization fails.
- PWA manifest, SVG icon, service-worker registration and static-shell caching are added. Authenticated API routes and model files are deliberately excluded from the cache.
- Browser execution checkpoints are stored in IndexedDB. A saved result is retried only while its server lease can still be renewed; otherwise the authoritative D1 queue/lease recovery remains responsible for retry.
- A workspace-scoped D1 compute-node registry and authenticated register/list/heartbeat/pause/revoke endpoints are added.
- Browser runtime registers a node and must present that registered node identity before claiming tasks.
- Shared TypeScript contracts define node types, task classes, protocol messages and privacy-aware node selection. Unit tests cover private-task isolation, explicit volunteer consent, sandbox verification and node priority.
- A second additive D1 migration creates the compute-node registry; CI validates the production migration chain.

Implemented in the current draft branch after the initial foundation:

- Added direct Ollama HTTP support for model discovery and chat inference, and registered the configured native Ollama runtime in the shared compute-node registry.
- Native Ollama scheduling now consults the same privacy-aware node-selection contract used by browser nodes.
- Browser and native task claims now enforce per-node concurrency in the atomic task-claim SQL, rather than relying only on a racy pre-check.
- Browser and native task starts share one workspace/day usage ledger and a configurable hard daily task cap. The default is 50 starts per workspace/day; `COMPUTE_MAX_DAILY_TASKS` can lower or raise it within the server-enforced 1–500 range.
- Model input and output limits are bounded for native scheduled execution.
- Frontend API fallback no longer points at localhost in a deployed build, and the API branch adds an allowlist rule for HTTPS Cloudflare Pages preview subdomains.
- CI now tests daily quota hard limits and reservation rollback.

Still not complete:

- The native worker currently uses the configured Ollama runtime as its single native node; full multi-native-node discovery, independent Ollama instances and load-balanced dispatch are not implemented.
- Volunteer execution is deliberately hard-disabled in the shared scheduler. Registration/consent records are not proof of isolation; no volunteer task-offer transport or independently attested sandbox is shipped. Do not enable community execution.
- End-to-end multi-node lease/recovery tests against a live authenticated D1 environment remain outstanding.
- The API CORS fix is in the feature branch but has not been deployed to the production Worker; the Pages preview alone does not prove browser-to-API connectivity.
- The Agent OS page now includes an on-device diagnostic panel for secure context, WebGPU adapter, WASM, IndexedDB writes, service worker, API connectivity, device-memory reporting and PWA display mode. It must still be run on the user's actual Chromebook.
- Sustained inference speed, thermal behavior, battery use, checkpoint recovery and real model loading still need testing on Chromebook hardware.
- Resource quotas currently cover task starts and native model limits; browser inference memory/time budgets, UI quota controls, free-tier exhaustion and broader multi-node load testing remain outstanding.

Do not mark all roadmap phases complete until these items pass the acceptance criteria above.


## Workspace isolation and native-node liveness hardening

- The scheduled native runtime now requires `WORKER_AGENT_WORKSPACE_ID`. If it is absent or invalid, execution fails closed and no schedule or task discovery runs.
- Due-schedule discovery and queued-task discovery are both constrained by that configured workspace. A single operator-configured runtime can no longer impersonate each workspace owner or consume queued work across tenants.
- The configured native node is registered/refreshed on each successful worker tick, even when its workspace has no queued tasks. Paused and revoked node states remain authoritative.
- The API's online freshness window is seven minutes, which accommodates the five-minute scheduled-worker cadence without displaying a healthy native node as offline between ticks.
- Regression tests cover missing workspace scope, workspace-filtered schedule discovery, workspace-filtered task discovery and idle native-node heartbeats.

The native worker is intentionally limited to one explicitly configured workspace/runtime pair. Multi-tenant native runtime pools require a separate per-workspace credential and ownership model; they must not be inferred from a shared global URL.
