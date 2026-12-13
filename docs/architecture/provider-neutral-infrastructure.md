# Provider-neutral infrastructure architecture

## Decision

BIGFISH application behavior must not depend on a hosting vendor. Compute, networking, persistence, secrets, object storage, and observability are ports behind provider-specific adapters. Provider selection is deployment configuration, not a reason to fork application logic.

**Budget policy for this project: $0.** A free tier is acceptable only when its limits are enforced as a hard stop with no automatic paid overage. A required payment method, unknown billing behavior, or unverified security capability makes a candidate ineligible until explicitly resolved. No paid fallback is permitted.

## Current reality (do not overstate portability)

The current repository is only partially provider-neutral:

- The intelligence orchestration and shared domain contracts are provider-neutral in intent.
- The browser runtime supports local Chromium and remote CDP-style connections; its current adapter configuration is still concentrated in `apps/browser-runtime/browser-provider.mjs`.
- The browser runtime is packaged as portable Node.js containers. The egress-isolation topology in `docker-compose.browser-runtime.yml` is portable, but host firewall and metadata protections must be independently verified on every host.
- The API still runs on Cloudflare Workers and several domain paths still use D1 directly. Workspace/session persistence uses the `WorkspaceRepository` port and `D1WorkspaceRepository` adapter. The task lifecycle now uses the shared `TaskRepository` port and `D1TaskStore` adapter; the intelligence engine consumes the shared task record. Agent execution and authenticated management now use the shared `AgentRepository` port and `D1AgentRepository` adapter, including workspace-scoped listing/creation, policy updates and lifecycle transitions. User-managed memory CRUD uses the `UserMemoryRepository` port and `D1MemoryRepository` adapter, including workspace/user/scope isolation and consent-safe source normalization. Project listing and creation use the `ProjectRepository` port and `D1ProjectRepository` adapter, with creation audit evidence written atomically. Audit event writes remain transactionally embedded in resource adapters. The reliability migration is now included in the isolated production migration CI chain, with tests for workspace-scoped idempotency-key uniqueness, JSON constraints, outbox indexes and foreign keys. Shared `IdempotencyStore` and `OutboxStore` contracts have first-provider D1 adapters for hash-bound replay, bounded event claims, lease-fenced acknowledgements, retry backoff, dead-lettering and recursive credential-key rejection for persisted JSON payloads. The intelligence-request producer writes its outbox event atomically with task creation and idempotency completion. Other aggregate mutation paths do not yet emit outbox events, and no live sink is configured or production-verified. Browser session persistence now uses the shared `BrowserSessionRepository` port and `D1BrowserSessionRepository` adapter, preserving workspace/user scoping, atomic concurrency reservation, idle expiry and hard lifetime enforcement. Global chat, aggregate dashboard queries, identity/JWKS verification and several runtime-specific data paths still use direct provider bindings. Recurring schedule listing, creation and status changes now use the shared `ScheduleRepository` port and `D1ScheduleRepository` adapter, with active-agent and explicit scheduling-permission checks repeated at insert time. Usage and budget snapshots now use the shared `UsageLedger` port and `D1UsageLedger` adapter, including reservations, settlement, release and hard budget disable on overrun.
- AUTHCORE is configured as an external OIDC/JWKS identity issuer. It is not yet behind a replaceable identity adapter.
- Existing Cloudflare deployments are not evidence that the whole platform can already be moved to another provider.

This milestone now includes shared capability and eligibility contracts, the browser-provider lifecycle port, and initial workspace, task, agent, project, user-memory, schedule, usage and browser-session persistence ports. These are first-provider adapters only; remaining persistence, identity, secrets, compute, network and observability boundaries are still in progress. This does not claim that a second provider is ready or that provider independence has been production-proven.

## Provider boundary

The platform is divided into stable domain ports and replaceable adapters:

| Concern | Domain-facing port | Provider adapter responsibility |
|---|---|---|
| Compute | Runtime deployment and lifecycle | Start/stop containers, health checks, restart policy |
| Network | Network policy and isolation evidence | Private networks, default-deny egress, metadata blocking, private control-plane path |
| Persistence | Workspace, task, agent, memory and audit repositories | Database-specific queries, transactions, migrations and backup/restore |
| Secrets | Secret read/write by logical key | Encrypted secret storage, access policy, rotation and redaction |
| Object storage | Blob put/get/delete and bounded signed access | Provider bucket, lifecycle policy, encryption and signed URLs |
| Observability | Structured logs, metrics and traces | Provider collection/export, retention and alert delivery |
| Identity | OIDC issuer/JWKS verification contract | AUTHCORE or another standards-compatible identity provider |

Domain code must depend on ports, never provider SDKs or provider-specific resource identifiers. Adapters translate between the port and vendor APIs. Provider-specific configuration belongs in deployment manifests and secret bindings.

## Shared provider eligibility contract

`packages/contracts/src/infrastructure.ts` defines:

- A finite list of infrastructure capabilities.
- Explicit capability states: verified, supported-but-unverified, or unsupported.
- Billing model and overrun behavior.
- A zero-cost requirement with a hard billing stop.
- A conservative evaluator that rejects unsupported controls and keeps unknown claims unverified.

A provider is not eligible merely because its marketing page says a feature exists. Security-critical capabilities require a stable evidence reference and independent verification. At minimum, production browser hosting requires verified container isolation, default-deny egress, metadata protection, and private control-plane access.

The evaluator is a policy gate, not a cloud scanner. Provider adapters and the deployment acceptance suite must produce the evidence.

## Required migration sequence

1. **Capability contract (this milestone):** establish provider-neutral capability names, evidence semantics and the $0 eligibility gate.
2. **Browser runtime port:** split local Docker, generic CDP and any future hosted-browser integrations into independently testable adapters behind one browser-provider interface. Preserve the existing egress and production attestation guards.
3. **Persistence ports (in progress):** extract API domain logic from direct D1 calls into repository interfaces. Workspace/session and task lifecycle now have shared contracts and D1 adapters. The task contract covers workspace-scoped listing and creation, bounded event history, atomic claim/lease ownership, completion, failure/retry scheduling, delegated task creation, cancellation and manual retry. The agent contract covers workspace-scoped lookup, bounded direct-report lookup, list/create, policy updates and status transitions; provider-specific configuration JSON is normalized inside the D1 adapter, and policy/status audit writes are guarded by successful state updates. The user-memory contract scopes reads and deletes to the authenticated workspace/user/user-owned scope, keeps user-created memory ineligible for training by default, and records creation audit evidence in the same D1 batch. The project contract scopes list/create operations to the workspace and writes project creation plus audit evidence in one D1 batch. The usage contract exposes provider-neutral budget snapshots and reservation/settlement operations; actual-cost overrun still disables the workspace budget. The schedule contract scopes every operation to the workspace and prevents schedule creation if the agent is no longer active or its scheduling permission changed. Continue with transaction-aware outbox producers, idempotency middleware integration, global-chat repository, and remaining aggregate/runtime persistence paths. Keep D1 as the first adapter; add another database adapter only after migration, transaction, concurrency and backup semantics are tested.
4. **Identity and secrets ports:** define OIDC/JWKS and secret-store contracts; keep current AUTHCORE/Worker bindings as adapters until a replacement is verified.
5. **Compute/network adapters:** keep container images and health contracts portable; implement host-specific firewall rules only in an adapter or deployment layer. No provider gets a security exemption.
6. **Observability and operations:** standardize health, metrics, structured audit events, backup/restore, restart and incident evidence.
7. **Conformance:** run the same contract suite against every candidate provider. Switching providers must be a configuration/adapter change, not a rewrite of domain logic.

Do not combine interface extraction with a one-shot database migration. Preserve data and rollback paths; make each adapter transition independently reviewable.

## Production and zero-cost gates

A deployment candidate must pass all of these before activation:

- Monthly cost is demonstrably $0 under the configured limits.
- Free usage stops safely before any paid overage; no automatic paid fallback.
- No payment method is required under the current strict budget policy.
- Required compute, persistence, secret, network and observability capabilities are present.
- Browser egress is default-deny outside the dedicated proxy; private, loopback, link-local, host-management and metadata destinations are blocked.
- Host and provider controls are tested from the actual deployment environment, including after restart/reboot.
- Secrets are not committed, exposed to the browser, or written to logs.
- Data export, backup, restore and rollback are tested.
- All conformance tests pass on the exact candidate adapter version.

Unknown is not a pass. A provider that cannot demonstrate a required control remains disabled.

## Non-goals and safeguards

- No paid infrastructure, trial conversion, resource provisioning or production deployment is authorized by this architecture.
- Do not set isolation attestation variables until real-host evidence has been independently reviewed.
- Do not remove security controls to fit a free tier.
- Do not promise unlimited AI inference or unlimited hosting. Free services have quotas, and BIGFISH must queue, degrade safely or stop when limits are reached.
- Keep provider-specific IDs, URLs and secrets out of domain models and browser responses.

## Exit criteria

This architecture milestone is complete when the shared contract compiles, its policy evaluator is covered by tests, the browser runtime consumes a provider port, and the current Cloudflare API dependencies are isolated behind domain repository and identity/secret interfaces. A second provider is not required to complete the abstraction, but provider independence is not production-proven until a second adapter passes the same conformance suite.
