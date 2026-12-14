# BIGFISH Agent OS — local-only rollout

Last updated: 2026-12-14

## Product decision

BIGFISH uses local-only compute for AI and agent execution. Cloud services may host the web shell, authenticated API, identity verification and persistent workspace/task metadata, but they must not run model inference, browser automation or background agent tasks.

## Intended runtime

- Model: `onnx-community/Qwen3-0.6B-ONNX`.
- Execution: browser Web Worker on the user's own device.
- Acceleration: WebGPU when available; WASM fallback when supported.
- Task transport: authenticated API requests and workspace-scoped D1 leases.
- Scheduling: local browser polling through `POST /v1/schedules/dispatch-due`.
- Remote model inference: disabled.
- Remote browser execution: disabled.
- Volunteer compute: disabled.
- Cloud Cron task execution: removed from the Worker configuration.

## Important operational limits

- The BIGFISH tab/PWA must remain open and the device awake for inference and schedule checks.
- Closing the app or powering off the device stops compute. Tasks remain queued or are recovered after lease expiry.
- WebGPU and memory support vary by Chromebook/browser. WASM fallback may be slower and may not fit every task.
- The model file is downloaded to the browser cache from its model distribution host; inference itself is local. This is model delivery, not hosted inference.
- The Cloudflare API still performs authenticated control-plane requests and stores workspace metadata. This is a hosted backend, not an always-on model runtime.

## Browser research limitation

The separate Playwright/Chromium service is not used. BIGFISH reports browser research as unavailable and instructs the model not to invent navigation or inspection. A future local browser integration must execute on the user's device and pass permission, origin isolation, URL validation and read-only safety tests before it can be enabled.

## Rollout verification

The local-only source change is being prepared on a feature branch. Until CI passes, the change is merged, and the production Worker/Pages deployment is verified, do not claim that production has switched to local-only mode.

Required release checks:

1. CI typecheck, production build and all test suites pass.
2. API deployment has no Cron Trigger and no scheduled handler.
3. Authenticated task creation, browser-node registration and task claim work.
4. The Qwen model loads in the target Chromebook browser.
5. A task is executed locally, lease-renewed and completed; its result and events persist in the correct workspace.
6. Due schedules are dispatched only while the local runtime is active.
7. Native/volunteer node registration is rejected.
8. Remote browser routes return the local-only disabled response.
9. No paid model provider, hosted runtime or remote browser service is activated.

## Security and cost guardrails

- Never place runtime tokens in source control, `wrangler.toml`, Vite variables or browser storage.
- Keep all database operations involving user-controlled input parameterized.
- Preserve workspace/user predicates in every persistence query and job boundary.
- Keep paused and revoked browser nodes from being reactivated by heartbeat traffic.
- Do not silently upload prompts, private memory or task results to model providers.
- No paid cloud compute or model service may be activated without a separate product decision.
