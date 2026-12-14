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

## Phase 4B — Provider-independent hosted compute runtime\n- [x] Add provider-neutral runtime provider, worker, lease and checkpoint contracts\n- [x] Add deterministic capability-aware provider selection\n- [x] Enforce free-only policy, payment-method restrictions and hard cost ceilings\n- [x] Validate worker resource limits and secret-reference boundaries\n- [x] Add broker-side live capability rechecks before provisioning\n- [ ] Implement and test the first provider-specific adapter\n- [ ] Verify a genuinely compatible free hosting plan and its billing constraints\n- [ ] Deploy the first hosted worker after provider approval\n- [ ] Connect outbound authenticated worker registration, task dispatch and heartbeat\n- [ ] Verify checkpoint recovery with the hosted worker and provider restart\n\n## Phase 5 — Agent execution
- [x] Add agent registry and task persistence
- [x] Define execution context and tool permission contracts
- [x] Add D1 task leases, retries, cancellation and event history
- [x] Define provider-neutral agent execution engine
- [x] Add bounded scheduled D1 task dispatcher, gated on a configured self-hosted local runtime
- [x] Deploy the scheduled Worker, apply D1 migrations through 0006, and configure its five-minute Cron Trigger
- [ ] Configure the explicit single-workspace scope and self-hosted local runtime; verify model-backed task execution end to end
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
- [ ] Add production monitoring for the deployed Worker, Cron Trigger, D1 health and runtime readiness
- [ ] Add end-to-end browser tests for sign-in, project and memory flows
- [ ] Add rate limits, abuse controls and workspace quotas
- [ ] Add data export and deletion workflows
- [ ] Add production monitoring, alerting and incident procedures
- [ ] Review accessibility, responsive behavior and operational documentation
