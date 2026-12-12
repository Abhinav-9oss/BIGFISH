# Browser runtime: deployment-level egress isolation runbook

## Status

Design/runbook only. This document does not implement host firewall rules, create a network namespace, deploy a container, or certify any provider. Keep PR #39 in draft and issue #37 open until the acceptance checks below are run against the actual hosting environment.

## What the repository currently proves

- The local Chromium provider starts Chromium with a pinned HTTP/HTTPS proxy.
- The proxy resolves A and AAAA records together, rejects mixed/non-public answers, and connects to the selected numeric address.
- Browser proxy integration tests cover redirects, subresources, and fail-closed behavior when the proxy stops.
- Production startup has an operator-attestation guard.

These are application-level controls and regression tests. The attestation variable is not enforcement. The browser-runtime Dockerfile runs the API service and Chromium in the same container; the current proxy is created inside that process and binds to loopback. The existing `docker-compose.runtime.yml` deploys the separate model/Ollama runtime, not the browser runtime. No production browser-runtime network boundary is defined by those files.

## Required local-provider topology

Use two distinct network trust zones:

1. **Browser runtime zone** — the browser-runtime container has no direct route to the public internet. It is attached only to a private, internal container network. Chromium and the browser API remain in this zone.
2. **Egress proxy zone** — a dedicated proxy service is attached to the private browser network and to a separate outbound network. It is the only service allowed to open public-web connections. The proxy must be a separate process/container, not merely a second process in the browser container's network namespace.
3. **Control-plane access** — expose the browser API only through the authenticated private tunnel/control-plane path. Do not publish the browser API or proxy ports publicly.
4. **Host enforcement** — apply host/provider firewall policy to the proxy container's outbound interface. Deny loopback, private, link-local, multicast, reserved, host-management, and cloud-metadata destinations; permit only the required DNS resolution path and public HTTP/HTTPS destinations. Also prevent the browser container from reaching the host gateway or using the proxy container as a general IP router.
5. **Remote CDP** — this topology does not protect a remote browser provider. The provider host must enforce and demonstrate its own equivalent network boundary. If the provider cannot supply verifiable controls, keep that provider disabled.

The current code does not yet implement this split topology. It needs a separately runnable proxy service, configurable proxy bind address/port, a browser-provider option to use the private proxy service URL, and a deployment manifest that attaches the browser runtime only to an internal network. Those changes must be tested before setting any production attestation variable.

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

1. Implement and test the separate proxy service and private-network topology.
2. Select the actual hosting provider and confirm it supports the required network controls.
3. Apply host/provider firewall policy in a non-production environment.
4. Run and independently review every acceptance check above.
5. Only then set `BROWSER_RUNTIME_EGRESS_ISOLATION_CONFIRMED=true` for the local provider.
6. Keep `BROWSER_RUNTIME_REMOTE_EGRESS_ISOLATION_CONFIRMED` unset unless the remote provider's own boundary has separately passed equivalent checks.

No deployment, provider activation, paid service, or production configuration change is authorized by this runbook.
