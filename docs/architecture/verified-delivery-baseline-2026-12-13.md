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
| #43 | Shared agent repository contract | #852 success |
| #44 | User-memory repository adapter | #857 success |
| #45 | Workspace project repository | #866 success |
| #46 | Task API repository boundary | #883 success |
| #47 | Usage ledger repository boundary | #887 success |
| #48 | Agent management repository boundary | #888 success |
| #49 | Schedule repository boundary | #892 success |

These PRs must be reviewed and integrated in dependency order. A green check on a draft PR is not the same as merged mainline functionality.

### Checkpoint and terminal recovery stack

| PR | Scope | Latest inspected CI |
|---|---|---|
| #14 | Shadow browser environment control plane | #894 success; D1 Reliability #11 success |
| #16 | Universal checkpoint engine foundation | #895 success; D1 Reliability #12 success |
| #17 | Checkpoint SDK and workflow recovery engine | #897 success; D1 Reliability #14 success |
| #18 | Browser/terminal/runtime recovery adapters | #349 success |
| #20 | Terminal/runtime checkpoint host recovery | #356 success |
| #22 | Restricted terminal executor and browser console | #374 success |
| #23 | Authenticated WebSocket terminal transport | #386 success |
| #25 | Terminal checkpoint recovery integration | #399 success |

These PRs are also open drafts and must be reviewed in dependency order. The restricted terminal is not a general-purpose shell or PTY. Physical Chromebook restart/reopen and live Tunnel checks are still separate acceptance tests.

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
