# BIGFISH delivery roadmap

## Phase 1 — Platform foundation
- [x] Initialize repository and workspace structure
- [x] Create OS-style dashboard shell
- [x] Define shared API contracts
- [x] Deploy Cloudflare Pages frontend and control-plane Worker API
- [x] Provision EU D1 database and initial schema
- [x] Add GitHub CI, build, type-check and live smoke checks
- [x] Connect frontend to live API status

## Phase 2 — Identity and workspace services
- [x] Connect AUTHCORE sign-in and sign-out return flow
- [x] Verify short-lived EdDSA JWTs against AUTHCORE JWKS
- [x] Initialize user and personal workspace records
- [x] Add workspace-scoped project create/list APIs
- [x] Add agent registry create/list APIs
- [x] Add task create/list persistence APIs
- [x] Add private memory create/list/delete APIs
- [x] Keep training consent off by default and record memory provenance
- [x] Add shared Global Chat with central D1 persistence, reporting and rate limits

## Phase 3 — Independent AI brain
- [x] Define provider-neutral model and agent orchestration contracts
- [x] Add capability-aware local model execution contracts
- [x] Add bounded task input/output and daily execution limits
- [x] Define agent tool grants and approval checks
- [x] Add D1 usage records, reservations and budget kill switch
- [x] Keep all hosted/paid provider routes out of the active product execution path
- [ ] Add response streaming to local AI Studio
- [ ] Add local model health, cache and storage controls

## Phase 4 — Browser-local AI foundation
- [x] Add Qwen3 0.6B browser inference worker
- [x] Prefer WebGPU and fall back to WASM where supported
- [x] Add local model loading progress and error handling
- [x] Keep prompts and inference inside the browser worker
- [x] Add browser capability diagnostics for WebGPU, WASM and IndexedDB
- [ ] Verify sustained model loading, memory use, speed and recovery on the target Chromebook
- [ ] Add model cache management and user-controlled deletion

## Phase 4B — Hosted compute
- [x] Remove hosted compute from the active product scope
- [x] Remove the Cloudflare Cron trigger for agent execution
- [x] Remove the scheduled API worker inference handler from the deployed API entry point
- [x] Reject native and volunteer compute-node registration
- [x] Disable remote Playwright/Chromium browser execution
- [ ] Remove or archive unused legacy provider-broker contracts after compatibility review

## Phase 5 — Agent execution
- [x] Add agent registry and task persistence
- [x] Route task list/create/events/cancel/retry and intelligence-request persistence through the provider-neutral TaskRepository
- [x] Route Agent OS dashboard aggregates through the provider-neutral AgentOSStatusRepository
- [x] Define execution context and tool permission contracts
- [x] Add D1 task leases, retries, cancellation and event history
- [x] Add browser-local task claim, heartbeat, completion and failure lifecycle
- [x] Add bounded browser-local checkpoints and interruption recovery
- [x] Add authenticated, workspace-scoped local schedule dispatch
- [x] Trigger due-schedule checks from the active browser runtime
- [x] Keep queued tasks durable when no local device is online
- [ ] Run end-to-end task execution on the target Chromebook
- [ ] Add local execution deadlines, dead-letter handling and lease renewal tests
- [ ] Add approval gates for consequential tool actions
- [ ] Add execution traces and replayable task events

## Phase 6 — Memory and learning
- [x] Add workspace/user memory schema and APIs
- [x] Add provenance and explicit-consent fields
- [x] Document training-data governance and model lifecycle
- [ ] Add local semantic retrieval and embeddings
- [ ] Add evaluation datasets and benchmark runs
- [ ] Add consent management, experiment tracking and local model registry
- [ ] Add fine-tuning workflows only after governance and evaluation are ready

## Phase 7 — Production hardening
- [ ] Add end-to-end browser tests for sign-in, project, memory and local inference flows
- [ ] Add rate limits, abuse controls and workspace quotas
- [ ] Add data export and deletion workflows
- [ ] Add production monitoring, alerting and incident procedures for the control plane
- [ ] Review accessibility, responsive behavior and operational documentation
- [ ] Design a local browser integration for safe, user-permissioned web research; do not use a remote browser worker
