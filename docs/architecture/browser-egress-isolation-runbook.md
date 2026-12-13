# Browser runtime: deployment-level egress isolation runbook

## Status

The repository now contains an initial Docker Compose isolation topology and CI coverage for its container-network boundary. This document does not implement host firewall rules, configure a production host, deploy a container, or certify any provider. Keep PR #39 in draft and issue #37 open until the acceptance checks below are run against the actual hosting environment.

## What the repository currently proves

- The local Chromium provider starts Chromium with a pinned HTTP/HTTPS proxy.
- The proxy resolves A and AAAA records together, rejects mixed/non-public answers, and connects to the selected numeric address.
- Browser proxy integration tests cover redirects, subresources, and fail-closed behavior when the proxy stops.
- Production startup requires both the operator attestation and a separately configured proxy URL.
- `docker-compose.browser-runtime.yml` places the browser-runtime container on an internal-only network and runs the proxy in a separate container attached to that network plus an outbound bridge.
- The Browser Runtime Container workflow now tests that the browser container cannot open a direct public TCP connection while it can reach the proxy for an HTTP request.

The attestation variable is not enforcement. The Compose topology enforces a container-level no-direct-public-route boundary for the browser container when deployed as written, but it does not replace host/provider firewall rules protecting the proxy container, host gateway, and cloud metadata services. The existing `docker-compose.runtime.yml` still deploys the separate model/Ollama runtime, not the browser runtime. No production browser-runtime deployment has been performed.

## Required local-provider topology

Use two distinct network trust zones:

1. **Browser runtime zone** — the browser-runtime container has no direct route to the public internet. It is attached only to a private, internal container network. Chromium and the browser API remain in this zone.
2. **Egress proxy zone** — a dedicated proxy service is attached to the private browser network and to a separate outbound network. It is the only service allowed to open public-web connections. The proxy must be a separate process/container, not merely a second process in the browser container's network namespace.
3. **Control-plane access** — expose the browser API only through the authenticated private tunnel/control-plane path. Do not publish the browser API or proxy ports publicly.
4. **Host enforcement** — apply host/provider firewall policy to the proxy container's outbound interface. Deny loopback, private, link-local, multicast, reserved, host-management, and cloud-metadata destinations; permit only the required DNS resolution path and public HTTP/HTTPS destinations. Also prevent the browser container from reaching the host gateway or using the proxy container as a general IP router.
5. **Remote CDP** — this topology does not protect a remote browser provider. The provider host must enforce and demonstrate its own equivalent network boundary. If the provider cannot supply verifiable controls, keep that provider disabled.

The repository now implements the split proxy service, configurable bind address/port, browser-provider support for the private proxy URL, and the internal-only browser network manifest. The CI network-boundary job uses a test-only flag to skip launching Chromium inside the disposable container because GitHub's Ubuntu runner blocks Chromium's user-namespace sandbox. The job still tests direct network access from the exact browser-runtime container network namespace; Chromium functional tests run separately. The flag is gated by `NODE_ENV=test`, defaults off, and production always starts Chromium with sandboxing enabled. `no-new-privileges` remains enabled. Exact-head CI must pass before treating the code as verified. Real-host route, firewall, host-gateway, metadata, restart, and authenticated-tunnel checks remain outstanding before setting any production attestation variable.

## Acceptance checks (must run on the real host)

- Inspect container network attachments and routes; prove the browser-runtime container has no public default route.
- From the browser-runtime container, attempt direct TCP access to a known public test endpoint and to controlled private/loopback/link-local test fixtures. Direct access must fail without relying on Chromium proxy settings.
- From the same container, verify that the dedicated proxy service is reachable over the private network.
- Through the proxy, verify a normal public HTTP/HTTPS request succeeds and the proxy's connected peer is the selected public IP.
- Through the proxy, verify private, loopback, link-local, reserved, and metadata test destinations are rejected before an upstream socket is opened.
- Verify the browser API is reachable only through the authenticated tunnel and that the proxy listener is not publicly exposed.
- Repeat after container restart and host reboot; capture firewall rules, network attachments, route tables, and test output as review evidence.
- Test proxy failure and confirm browser navigation fails closed.
- Repeat the direct-egress checks from every remote provider host before enabling remote CDP.

Do not use a successful page load, a proxy configuration, a passing unit test, or an environment variable as proof of host isolation. Record the provider, host OS, container runtime, firewall implementation, exact test commands, observed peer addresses, and evidence artifacts in the issue before changing the attestation variable.

## Rollout gate

1. Pass exact-head CI for the separate proxy service and private-network topology.
2. Select the actual hosting provider and confirm it supports the required network controls.
3. Apply host/provider firewall policy in a non-production environment.
4. Run and independently review every acceptance check above, including the automated container-network test and the additional real-host checks.
5. Only then set `BROWSER_RUNTIME_EGRESS_ISOLATION_CONFIRMED=true` for the local provider.
6. Keep `BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED` unset unless the remote provider's own boundary has separately passed equivalent checks.

No deployment, provider activation, paid service, or production configuration change is authorized by this runbook.
