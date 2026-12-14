# BIGFISH Local-Only Compute Architecture

**Status:** Active architecture decision  
**Decision:** Local-only AI and agent execution. Hosted services are restricted to the control plane.  
**Cost policy:** No rented compute, hosted model inference, remote browser workers or volunteer compute.

## 1. Decision

BIGFISH executes model inference on the user's own device through the browser-local Qwen3 runtime. The app uses WebGPU where supported and WASM fallback where practical. The browser must remain open and the device awake.

The existing Cloudflare Pages/Worker and D1 services remain the hosted control plane for authentication, workspace persistence, task leases, schedule records and synchronization. They do not execute agent models, browser automation or background agent tasks.

## 2. Execution topology

```text
BIGFISH Web / PWA
  | authenticated API requests
  v
Cloudflare control plane
  | identity · workspace data · task records · leases
  | no Cron task runner · no model endpoint · no remote browser
  v
User's own browser device
  | Qwen3 in Web Worker
  | WebGPU or WASM
  | local checkpoints
  | local task polling and schedule dispatch
  v
Task result + bounded metadata sync to workspace API
```

No external device, rented VM, hosted model provider or community node may receive an execution lease.

## 3. Scheduling

The browser runtime checks for due schedules every 30 seconds while it is active and calls the authenticated workspace-scoped dispatcher. The dispatcher can materialize at most ten due tasks per call. Conditional updates and parameterized queries prevent cross-workspace schedule access and duplicate schedule creation.

When the browser closes or the device sleeps, schedule dispatch stops. Due work is queued after the local runtime next starts. BIGFISH does not promise unattended or always-on execution.

## 4. Privacy and data handling

- Private prompts and model context are sent to the local browser worker for inference.
- The API receives task instructions/results only as required for authenticated persistence and coordination.
- No model provider receives prompts as an inference request.
- No volunteer compute is used.
- Local checkpoints store bounded task metadata only; they do not store credentials, prompts or model results in localStorage.
- Workspace membership and task lease ownership are verified server-side.

## 5. Resource limits

- One local browser inference task per device by default.
- WebGPU capability is checked before use; WASM fallback may be slow or memory-limited.
- Device sleep, browser suspension, memory pressure and tab closure interrupt execution.
- Task leases expire and can be safely reclaimed.
- No unlimited-compute claim is made. Local CPU, GPU, memory, battery and storage are finite.

## 6. Browser automation

Remote Playwright/Chromium is disabled. The browser model receives no navigation, inspection, link-following or search tools and must report when a task requires external research. A future browser extension/device bridge must be local, explicitly permissioned, origin-safe and independently security-tested before enabling website interaction.

## 7. Explicit non-goals

- Hosted model inference or paid AI APIs.
- Cloud VMs, containers or workers for agent execution.
- Cloudflare Cron as an agent scheduler.
- Remote Playwright or browser sessions.
- Volunteer/community compute.
- Background execution while all user devices are offline.
- Unlimited compute for free.
