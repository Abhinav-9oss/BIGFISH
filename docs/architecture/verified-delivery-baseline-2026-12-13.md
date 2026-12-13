# BIGFISH verified delivery baseline

**Baseline date:** 2026-12-13  
**Repository:** `Abhinav-9oss/BIGFISH`  
**Baseline branch:** `main`  
**Purpose:** Keep progress reporting tied to a stable, inspectable scope. This document deliberately does not assign a percentage until the roadmap has explicit weights and acceptance evidence.

## 1. Mainline facts verified

- The repository is a TypeScript/npm-workspaces platform with a Cloudflare Pages web app, Cloudflare Worker API, D1 persistence, AUTHCORE identity verification, and shared contracts/intelligence/runtime packages.
- The repository README documents the platform shell, identity verification, workspace/project/agent/task/memory APIs, Global Chat, usage/budget controls, and a provider-neutral agent engine.
- Mainline BIGFISH CI run #885 completed successfully for commit `eb5d2016472d63e4e06a4d0f6ec80a8949047586` (2026-12-13).
- PR #39 (browser egress security) merged on 2026-12-13.
- PR #40 (zero-cost provider-neutral infrastructure contracts and initial workspace repository boundary) merged on 2026-12-13.
- No conclusion about production browser isolation follows from the application-level proxy or Compose CI alone. The real host firewall/network policy and provider-host isolation evidence remain mandatory.

## 2. Open implementation work — do not count as mainline-complete

### Persistence extraction stack

These are open draft PRs, stacked in dependency order:

| PR | Scope | Latest inspected CI |
|---|---|---|
| #42 | Shared task repository contract | #846 success |
| #43 | Shared agent repository contract | #986 success |
| #44 | User-memory repository adapter | #927 success |
| #45 | Workspace project repository | #866 success |
| #46 | Task API repository boundary | #1063 success |
| #47 | Usage ledger repository boundary | #984 success |
| #48 | Agent management repository boundary | #987 success |
| #49 | Schedule repository boundary | #1064 success |

These PRs must be reviewed and integrated in dependency order. A green check on a draft PR is not the same as merged mainline functionality.

### Checkpoint and terminal recovery stack

| PR | Scope | Latest inspected CI |
|---|---|---|
| #14 | Shadow browser environment control plane | #995 success; D1 Reliability #25 success |
| #16 | Universal checkpoint engine foundation | #996 success; D1 Reliability #26 success |
| #17 | Checkpoint SDK and workflow recovery engine | #997 success; D1 Reliability #27 success |
| #18 | Browser/terminal/runtime recovery adapters | #1115 success |
| #20 | Terminal/runtime checkpoint host recovery | #1139 success |
| #22 | Restricted terminal executor and browser console | #1142 success |
| #23 | Authenticated WebSocket terminal transport | #1143 success |
| #25 | Terminal checkpoint recovery integration | #1144 success |

These PRs are also open drafts and must be reviewed in dependency order. The restricted terminal is not a general-purpose shell or PTY. Physical Chromebook restart/reopen and live Tunnel checks are still separate acceptance tests.

## 2A. Additional implementation stacks and verified hardening

### Zero-cost compute foundation

- PR #13 (hybrid zero-cost compute foundation) is an open draft based on main; latest inspected CI run #994 passed.
- A worker upsert guard now preserves paused and revoked compute-node states instead of silently reactivating them on heartbeat. The guard passed CI on the PR #13 branch and the dependent checkpoint/terminal branches.

### Reliability, global chat, status, and provider ports

| PR | Scope | Latest inspected CI |
|---|---|---|
| #51 | Idempotency and transactional outbox repositories | #1055 success |
| #52 | Atomic idempotency for intelligence requests | #1056 success |
| #53 | Transactional outbox delivery | #1057 success |
| #54 | Global Chat repository boundary | #1058 success |
| #55 | Agent OS status repository | #1059 success |
| #56 | Intelligence request repository | #1060 success |
| #57 | Platform status repository | #1061 success |
| #59 | Provider-neutral identity and secret ports | #1068 success |

These are open draft PRs. PR #58 is a NEXUS change and is intentionally outside this BIGFISH baseline.

### Additional hardening completed on draft branches

- Shadow-environment listings are scoped to both workspace and authenticated owner.
- Checkpoint retention limits are enforced in the atomic insert predicate; idempotency replay also binds adapter type/version, task/step, and compatibility metadata.
- Shadow-state validation is compiled TypeScript and covered by API tests.
- User-memory deletion, schedule lifecycle changes, and agent creation now write their audit records in the same D1 batch as the state change.
- Task creation rejects inactive assigned agents; usage settlement rejects invalid token counts and provider identities.
- Agent status queries guard malformed JSON and clamp displayed concurrency to the supported range.
- Idempotency and outbox persistence reject secret-like values; canonical request hashing preserves prototype-named JSON keys.
- Public Global Chat rejects common credential-like values before persistence.
- Terminal/browser checkpoint text redacts common credential patterns; malformed encoded terminal session identifiers are rejected.
- AUTHCORE JWKS selection now requires a signing-capable Ed25519 key, and auth health reports unavailable when no usable signing key exists.
- Browser checkpoint URLs are limited to HTTP(S), URLs with embedded credentials are rejected, and credential-like query/fragment values are redacted.
- The local runtime container runs non-root with a read-only filesystem, dropped capabilities, no-new-privileges, an authenticated health check, and a tunnel dependency on runtime health; Docker Compose configuration validation passed in CI.
- CI's read-only production smoke checks reported the deployed API database connected and AUTHCORE JWKS available. This verifies the current mainline deployment's health only; it does not mean the draft-PR features are deployed or that the local runtime host is operational.

All items above remain draft-branch work until reviewed and merged. Green CI on these branches is not production acceptance.

## 3. Remaining roadmap gates

The current roadmap and architecture documents identify these incomplete areas:

- Response streaming.
- Explicit owner approval before any paid provider route can be enabled; paid routes remain disabled under the current $0 project constraint.
- A separately operated self-hosted local inference runtime and its health/resource checks.
- A compatible free hosted compute adapter, independently verified free billing limits, authenticated worker registration, dispatch, heartbeat, and checkpoint recovery.
- Production deployment and end-to-end verification of the scheduled Worker and local runtime.
- Execution deadlines, dead-letter handling, lease renewal, consequential-action approval gates, traces and replay.
- Semantic memory retrieval/embeddings, evaluation datasets, benchmarks, consent management, experiment tracking and model registry.
- End-to-end browser tests, abuse controls, quotas, export/deletion, monitoring, alerting, incident procedures, accessibility and responsive review.
- Real-host browser egress isolation evidence, including firewall/metadata protection and restart/reboot checks.
- Physical Chromebook recovery verification.

## 4. Non-negotiable constraints

- Project infrastructure budget remains **$0**.
- Do not provision paid resources, enable paid overage, configure automatic paid fallback, or require a payment method.
- Do not deploy production changes or apply production migrations without explicit authorization and a reviewed rollout plan.
- Do not merge draft PRs or bypass dependency order, review, or required checks.
- Do not set browser-isolation attestation variables without independently verified real-host evidence.
- Preserve AUTHCORE, workspace isolation, least privilege, prepared/parameterized SQL, and all existing security controls.
- Do not claim a browser, terminal, model, or worker is running unless a real health/operation check proves it.
- Do not count open PRs as delivered mainline features.

## 5. Progress reporting rule

Report progress against named roadmap phases and acceptance gates, not a single unweighted percentage. A phase is complete only when:
1. Its implementation is merged to the designated integration branch.
2. Required CI and security checks pass on the merged commit.
3. Its documented acceptance tests pass.
4. Any required deployment, migration, host/device, or operational verification has actual evidence.

A capability blocked by the $0 constraint or by missing external host/provider access must be reported as blocked, not silently marked complete. Recompute any overall percentage only after the roadmap is decomposed into weighted, testable deliverables and the weights are published.
