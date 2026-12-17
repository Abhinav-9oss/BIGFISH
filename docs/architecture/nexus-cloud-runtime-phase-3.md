# NEXUS Phase 3 — Remote Linux Workspace Architecture

**Status:** architecture selected; implementation and provisioning are gated  
**Selected runtime:** Cloudflare Containers + Durable Objects (durable-object scheduling policy)  
**Product boundary:** NEXUS remains its own product. BIGFISH may provide an optional, separately authenticated runtime service; it must not become NEXUS's identity provider or be merged into the NEXUS desktop.

## 1. Product decision

Keep the existing local-first NEXUS desktop as the default and preserve its IndexedDB workspace. Add an optional **Remote Linux Workspace** mode backed by an isolated Linux container. NEXUS remains the desktop UI; the container supplies a remote filesystem, shell, processes, and application-preview origin.

The first release is a browser desktop with a remote Linux shell/workspace, not a pixel-streamed GNOME/KDE desktop. A full graphical Linux desktop would require a separate VNC/noVNC design, a larger container, and a higher resource budget; it is deliberately not implied by this milestone.

## 2. Provider selection

Use Cloudflare Containers controlled by a Durable Object using the `durable_object` scheduling policy. Use the current Sandbox 1.0 / Durable Object Container API rather than starting a new project on the legacy Sandbox SDK 0.x.

Reasons:
- It provides a real isolated Linux container with its own filesystem, processes, and kernel boundary.
- A Durable Object gives each remote workspace a single serialized control point for ownership, lifecycle, snapshots, terminals, and preview routing.
- The Container API supports process execution, PTY terminals, inactivity timeouts, snapshots, and port-based application previews.
- NEXUS can remain a static/browser-first application and talk to a separate runtime API.

Official references:
- https://developers.cloudflare.com/sandbox/
- https://developers.cloudflare.com/sandbox/get-started/
- https://developers.cloudflare.com/sandbox/commands/open-a-terminal-in-the-browser/
- https://developers.cloudflare.com/sandbox/files/save-and-restore-a-workspace/
- https://developers.cloudflare.com/sandbox/concepts/lifetime/
- https://developers.cloudflare.com/containers/platform/pricing/
- https://developers.cloudflare.com/containers/platform/limits/

## 3. Product and identity separation

NEXUS and BIGFISH must retain separate product names, login pages, sessions, and deployment identities.

The remote runtime is optional and explicitly linked:
1. A user signs in to BIGFISH through BIGFISH's existing AUTHCORE flow in a separate tab.
2. BIGFISH issues a short-lived, single-use pairing code scoped to one workspace and one NEXUS runtime grant.
3. NEXUS exchanges the code with the runtime service and stores only the resulting revocable, scoped grant in its own local storage.
4. BIGFISH stores only a hash of the grant secret, its workspace/user owner, scopes, expiry, and revocation state.
5. The user can revoke the grant from BIGFISH. Revocation must close active terminals and prevent new runtime operations.

Do not reuse BIGFISH access tokens as NEXUS login tokens. Do not silently sign a NEXUS user into BIGFISH. Do not put long-lived provider secrets in browser code, localStorage, URLs, logs, or container environment variables.

Pairing codes must be cryptographically random, single-use, short-lived (five minutes maximum), stored hashed, rate-limited, and exchanged over HTTPS. Runtime grants must be stored hashed server-side, scoped to one workspace, revocable, and rotated on re-pairing.

## 4. Runtime topology

```text
NEXUS browser desktop
  ├─ Local mode: IndexedDB (unchanged, default)
  └─ Remote mode: short-lived runtime grant
       │ HTTPS / authenticated WebSocket
       ▼
NEXUS Runtime API (separate Worker/service)
  ├─ grant verification + origin checks + quotas
  ├─ D1 metadata (owner, session, snapshot ID, usage ledger)
  ├─ Durable Object per opaque workspace runtime ID
  │    ├─ container lifecycle / inactivity timeout
  │    ├─ PTY + tmux terminal
  │    ├─ file operations
  │    ├─ snapshot create / restore
  │    └─ authenticated preview proxy
  └─ Cloudflare Container (Linux)
       ├─ /workspace
       ├─ bash, tmux, git, Node.js, Python
       └─ user processes and development servers
```

The runtime service must be a separate deployment from the existing BIGFISH API and the NEXUS Pages frontend. Keep the existing BIGFISH browser-agent runtime and compute-node provider adapters independent.

## 5. Container baseline

Start with the `basic` instance type for the first remote shell/workspace pilot:
- 1/4 vCPU
- 1 GiB memory
- 4 GB disk

The smaller `lite` type (1/16 vCPU, 256 MiB, 2 GB) is too constrained for a useful general development workspace. Do not silently scale up. A full GUI desktop would need a separate sizing and cost review.

Use a minimal Debian-based image with:
- non-root `nexus` user
- bash, tmux, git, curl, ca-certificates
- Node.js and Python runtimes
- a fixed `/workspace` home
- no Docker daemon, privileged mode, host mounts, or host networking
- read-only base image where practical; workspace data is the only user-persistent area

Pin the container image and helper/package versions. Deploy the Worker and image as one versioned release.

## 6. Session and terminal lifecycle

- One Durable Object is the authority for one opaque remote workspace ID.
- Enforce one active container per linked workspace for the initial pilot.
- Use an inactivity timeout of five minutes; reapply it when a Durable Object restarts and discovers an existing running container.
- Set a hard maximum session length of 60 minutes for the initial pilot.
- Do not use indefinite keep-alive.
- A browser terminal uses xterm.js over an authenticated WebSocket attached to a PTY/tmux session.
- Validate the WebSocket origin, grant scope, workspace ownership, session state, and terminal dimensions before accepting the socket.
- Bound input frame sizes, resize messages, output buffering, and concurrent terminal connections.
- Revoke and close active sockets when the runtime grant is revoked or expires.

## 7. Files and persistence

- All remote paths are rooted under `/workspace`; reject absolute paths outside that root, traversal segments, NUL bytes, and symlink escapes.
- File operations go through a typed API, never through arbitrary shell-string concatenation.
- Use the Cloudflare Container snapshot API for short-term point-in-time filesystem recovery.
- Snapshot restore starts a new container: it does not restore memory, processes, or mounted filesystems. Recreate terminal processes and development servers after restore.
- Snapshots are currently public beta, limited to 20 GB, and expire 30 days after creation or the most recent restore. Do not treat them as permanent backups.
- For longer retention, add an R2-backed directory backup with explicit per-workspace isolation and lifecycle cleanup. Keep R2 credentials in the Worker, never inside the container.
- A successful file save must complete before a snapshot is acknowledged. Serialize writes and snapshot creation through the Durable Object.

## 8. Network and preview security

Default container egress to disabled. Do not use `enableInternet: true` as a general fix.

When package installation or a preview needs outbound access:
- route outbound HTTPS through a Worker-controlled hostname policy;
- allow only explicit, validated hostnames and ports;
- resolve and validate addresses to block loopback, private, link-local, metadata, and internal networks;
- do not expose provider credentials to the container;
- apply per-workspace byte, request, and time limits;
- log the policy decision without logging secrets or user file contents.

Application previews must be proxied through the Worker with short-lived signed access, workspace ownership checks, allowed-port registration, and a restrictive response policy. Never publish a raw container IP, Docker port, or unauthenticated preview URL.

The browser terminal and preview proxy must not be a generic public tunnel or open proxy.

## 9. Cost guardrails — hard deployment gate

Cloudflare's published Containers pricing states that Containers/Sandboxes are not available on the Workers Free plan. They require the Workers Paid plan, which has a $5 USD/month minimum, and additional usage can be billed. Included monthly usage currently lists 25 GiB-hours of memory, 375 vCPU-minutes, and 200 GB-hours of disk; EU egress has a separate included allotment. Workers and Durable Objects usage are billed as well.

For a single `basic` instance, a conservative pilot cap is:
- one concurrent container per linked workspace;
- 20 total container-hours per account per month;
- five-minute idle timeout;
- 60-minute maximum session;
- no auto-start in the background;
- no keep-alive;
- fail closed when the monthly quota is exhausted.

At 1 GiB memory and 1/4 vCPU, 20 wall-clock hours consume at most 20 GiB-hours and 300 vCPU-minutes even if CPU is fully active, leaving margin below the currently published included memory and CPU allotments. This is a conservative design estimate, not a billing guarantee: Workers, Durable Objects, egress, logs, storage, and pricing changes must also be considered.

**Do not enable Containers, upgrade a plan, create billable resources, or deploy this provider until the account owner/guardian has reviewed and approved the paid plan and cost controls.** No billing change or resource provisioning is part of this architecture decision.

## 10. Required acceptance tests before activation

### Identity and tenancy
- Pairing code is single-use, expires, and cannot be guessed or replayed.
- A grant cannot access another workspace or runtime ID.
- Revoked/expired grants fail closed and terminate active terminal sessions.
- NEXUS local mode works without any BIGFISH account or runtime connection.

### Container isolation
- Two workspaces never share a container, filesystem, PTY, environment, or snapshot.
- Container starts with outbound networking disabled.
- Host metadata, private networks, loopback, and internal service targets are unreachable.
- Container runs as non-root and has no privileged or host-level access.

### Lifecycle and persistence
- Repeated requests reach the same Durable Object and running workspace.
- Idle timeout, hard lifetime, restart recovery, stop, and explicit deletion work.
- Snapshot restore recovers files but does not claim to restore processes.
- File paths, symlinks, upload size, disk usage, and snapshot size are bounded.

### Terminal and previews
- Only authenticated, authorized WebSocket upgrades are accepted.
- Terminal input/output, dimensions, and connection count are bounded.
- Preview URLs are signed, short-lived, and workspace-scoped.
- No direct container address or unauthenticated port is exposed.

### Cost controls
- Monthly wall-clock quota and concurrency limit are atomic under parallel requests.
- Quota exhaustion prevents container start.
- Idle containers stop and do not remain billable indefinitely.
- Usage accounting is reconciled with provider metrics before wider rollout.

## 11. Activation checklist

This milestone remains blocked until all of the following are true:
1. Account owner/guardian approves the Workers Paid plan and cost ceiling.
2. A separate NEXUS-to-BIGFISH pairing/grant flow is implemented and security-tested.
3. The separate runtime Worker, Durable Object, D1 metadata, and container image are implemented.
4. CI validates the container image, runtime API, tenancy, egress, terminal, snapshot, and quota behavior.
5. Staging provisioning is explicitly approved and verified.
6. Production activation is separately approved and independently smoke-tested.

Until then, the current local-first NEXUS remains the stable default. No fake cloud terminal, simulated Linux shell, or unverified provider endpoint should be presented as a real Cloud PC.
