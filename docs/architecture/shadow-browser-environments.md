# BIGFISH Shadow Browser Environments

## Goal

Provide each BIGFISH workspace with private, independently persisted browser-environment records. The control plane can create and manage multiple environments without tying their durable state to the Chromebook browser profile.

## First milestone: durable control plane

- Workspace- and owner-scoped environment records in Cloudflare D1.
- A bounded per-workspace active-environment limit (initially 5) to prevent accidental runaway resource use.
- Versioned JSON state items (up to 32 KiB each, 100 items per environment) stored independently of the browser tab.
- Explicit lifecycle states: `waiting_for_host`, `provisioning`, `ready`, `stopped`, `failed`.
- API responses report `executionReady: false` until a real isolated host is deployed and attested.
- Stopping an environment preserves its saved state; deleting a browser session must not delete its persisted data.

## Security boundaries

- Every operation requires a verified BIGFISH session and checks both workspace and owner IDs.
- No cookies, passwords, authentication tokens, browser profile secrets, or arbitrary executable code are accepted as environment state.
- State is JSON data only and has a strict byte/item limit.
- Volunteer compute is not eligible to host private environments.
- Browser environments must never be reported as ready based only on a database record or a browser-tab heartbeat.

## Next milestones

1. Add an owner-controlled isolated browser host adapter (Playwright/Chromium) with per-environment process/container boundaries.
2. Add host attestation, environment leases, health heartbeats, and bounded autoscaling.
3. Add object storage for larger project files and immutable snapshots; D1 remains metadata/state storage only.
4. Add end-to-end tests for cross-workspace isolation, owner checks, quotas, state revisioning, recovery, and host loss.
5. Add an operator-configured budget ceiling and fail-closed behavior when free capacity is exhausted.

## Cost policy

The control plane uses existing BIGFISH D1 infrastructure and does not create paid infrastructure. It does not promise unlimited free browser compute. No cloud browser host is provisioned by this milestone.
