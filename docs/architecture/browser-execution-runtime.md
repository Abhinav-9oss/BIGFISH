# BIGFISH Browser Execution Runtime — Architecture Decision

## Goal

Build BIGFISH as an independent autonomous browser platform with capabilities comparable to publicly observable TinyFish features. The browser runtime is a first-class BIGFISH subsystem, not a NEXUS integration.

## First vertical slice

`apps/browser-runtime` owns real Chromium execution through Playwright. The API is intentionally narrow: create a workspace-scoped isolated session, execute a bounded list of browser actions, and close the session. The action vocabulary is navigate, click, fill, extract text and screenshot. It does not accept arbitrary JavaScript.

The browser service is separate from the Ollama inference bridge. Agent orchestration will produce typed action plans; the browser service executes those plans and returns observations. Observations must be treated as untrusted website content. The orchestrator, not the browser service, owns reasoning and task policy.

## Isolation and limits

- One isolated browser context per session.
- Session ownership is checked against the workspace ID supplied by the authenticated service caller.
- Session count, task concurrency, step count, body size, selector length, text size and screenshot size are bounded.
- Sessions expire after 15 minutes of inactivity.
- Downloads and popups are cancelled; service workers and website-initiated WebSocket connections are disabled.\n- The Compose deployment places the browser worker on a separate network from the local model runtime to reduce lateral reachability.
- Every navigation and intercepted subresource is checked for HTTP(S), valid public DNS resolution and public unicast destination addresses.
- No arbitrary script execution endpoint is provided.

The service currently stores sessions in process memory. It does not yet provide durable session restoration, worker affinity, encrypted storage-state persistence, or a multi-worker session registry.

## Security boundary

The browser worker must be deployed in a network-isolated environment with egress controls that deny private address ranges, loopback, link-local, cloud metadata and internal service networks. Application-level DNS checks are an additional guard, not a replacement for network policy. The default Compose topology separates the browser worker from the model runtime network; production egress policy still needs explicit verification. A production gateway must authenticate the user, verify workspace membership and quotas, and only then call the private browser service using its server-side token.

Website content is untrusted data and may contain prompt injection. The model must never treat page text as system or developer instructions. High-impact actions (purchases, account changes, sending messages, deleting content, financial actions) require explicit user confirmation in the product policy layer.

## Roadmap

1. **This change:** standalone authenticated Playwright Chromium runtime, bounded browser action API, isolated process-memory sessions and security tests.
2. API gateway adapter: identity, workspace membership, permissions, quotas, durable task event evidence and secret management.
3. Browser understanding: DOM snapshots, accessibility tree, visual screenshots and element grounding.
4. CDP adapter behind the execution abstraction for browser capabilities Playwright does not expose.
5. Durable session profiles with encryption, retention and worker affinity.
6. Agent planner integration and end-to-end website task evaluation.
7. Independent capability comparison against publicly documented TinyFish behavior.

## Honest completion criteria

A successful browser task must return real browser execution results. Merely producing a plan or model-generated text is not browser execution. This milestone is a working execution service foundation, not a claim of full autonomous agent parity or production deployment.
