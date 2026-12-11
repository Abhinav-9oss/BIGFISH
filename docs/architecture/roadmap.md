# BIGFISH delivery roadmap

## Phase 1 — Platform foundation
- [x] Initialize repository and workspace structure
- [x] Create OS-style dashboard shell
- [x] Define shared API contracts
- [x] Deploy Cloudflare Pages frontend and Worker API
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
- [x] Define provider-neutral model routing contracts
- [x] Add local/managed/external provider eligibility rules
- [x] Add capability-aware routing and fallback selection
- [x] Add per-request and daily cost-budget enforcement
- [x] Define agent tool grants and approval checks
- [x] Implement Workers AI, OpenAI-compatible, Anthropic and local runtime adapter interfaces
- [ ] Add response streaming
- [x] Add D1 usage records, reservations and budget kill switch
- [ ] Keep all paid provider routes disabled unless the platform owner explicitly approves a future change

## Phase 4 — Local AI foundation
- [x] Define a provider-neutral adapter interface
- [x] Add health-checked local runtime adapter and model readiness checks
- [x] Define a self-hosted local runtime HTTP contract
- [ ] Select and deploy a self-hosted local inference runtime
- [ ] Add model health, capability and resource checks at runtime deployment
- [ ] Add local model management and versioning

## Phase 5 — Agent execution
- [x] Add agent registry and task persistence
- [x] Define execution context and tool permission contracts
- [x] Add D1 task leases, retries, cancellation and event history
- [x] Define provider-neutral agent execution engine
- [x] Add bounded scheduled D1 task dispatcher, gated on a configured self-hosted local runtime
- [ ] Deploy and verify the scheduled Worker in production
- [ ] Run end-to-end task execution against the self-hosted local runtime
- [ ] Add execution deadlines, dead-letter handling and lease renewal
- [ ] Add approval gates for consequential tool actions
- [ ] Add execution traces and replayable task events

## Phase 6 — Memory and learning
- [x] Add workspace/user memory schema and APIs
- [x] Add provenance and explicit-consent fields
- [x] Document training-data governance and model lifecycle
- [ ] Add semantic retrieval and embeddings
- [ ] Add evaluation datasets and benchmark runs
- [ ] Add consent management, experiment tracking and model registry
- [ ] Add fine-tuning workflows only after governance and evaluation are ready

## Phase 7 — Production hardening
- [ ] Add end-to-end browser tests for sign-in, project and memory flows
- [ ] Add rate limits, abuse controls and workspace quotas
- [ ] Add data export and deletion workflows
- [ ] Add production monitoring, alerting and incident procedures
- [ ] Review accessibility, responsive behavior and operational documentation

## Phase 8 — NEXUS Browser and dual runtimes
- [x] Add NEXUS Browser to the authenticated workspace
- [x] Add browser-local file editing and browser storage
- [x] Add isolated JavaScript execution with a hard timeout
- [ ] Verify browser execution and UI in CI/preview
- [x] Add authenticated runtime capability/status endpoint
- [x] Connect NEXUS Browser to runtime status
- [ ] Add runtime capability and execution contracts
- [ ] Add authenticated execution records, quotas and cancellation
- [ ] Build an authorized local device connector
- [ ] Select a cloud Linux execution provider only after cost and isolation review
- [x] Add authenticated cloud file sync for NEXUS workspace files
- [ ] Add file version history and agent-to-runtime integration

### NEXUS-6 — Browser desktop shell
- [x] Add a browser-rendered desktop surface and app launcher.
- [x] Add desktop icons, searchable Start menu, taskbar and live clock.
- [x] Add movable, minimizable, maximizable, closable and resizable app windows.
- [x] Add session-level desktop wallpaper settings.
- [x] Add Cloud Files and Code Studio app windows.
- [x] Persist desktop wallpaper preferences through authenticated cloud settings.
- [x] Add nested cloud folders, text upload/download, rename and delete controls.
- [x] Save and restore open-window layout through authenticated desktop settings.
- [x] Add sandboxed Browser app and App Library install/remove controls.
- [x] Add browser-permission Notifications app and Runtime Manager.
- [ ] Add further first-party productivity apps and offline app packaging.
