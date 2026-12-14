# Local browser inference

The active BIGFISH Agent OS runtime is the browser-local Qwen3 worker. Model inference runs on the user's device, not on the API Worker or a hosted model provider.

## Runtime contract

- Model ID: `onnx-community/Qwen3-0.6B-ONNX`.
- Preferred backend: WebGPU.
- Fallback backend: WebAssembly where supported.
- Execution isolation: dedicated browser Web Worker.
- Task transport: authenticated workspace-scoped claim/heartbeat/complete/fail API.
- Recovery: short-lived D1 task leases plus bounded browser-local checkpoint metadata.

The browser worker must be explicitly started by the user. Auto-resume is opt-in. The browser must remain open and the device awake; no service worker or Cloudflare Worker is treated as an always-on inference host.

## Retired remote runtime path

The former `apps/runtime` Ollama bridge and `LOCAL_RUNTIME_URL` / `LOCAL_RUNTIME_TOKEN` / `LOCAL_MODEL_ID` Worker settings are not part of the active local-only execution path. Do not configure a Cloudflare Tunnel or remote Ollama host for BIGFISH Agent OS.

## Safety

- No Workers AI, OpenAI, Anthropic, Gemini or other hosted model fallback.
- No runtime API token is stored in browser storage.
- Model downloads and inference are separate: model weights may be fetched from their distribution host, but prompts are processed locally after loading.
- If the model cannot load or the device lacks enough resources, keep tasks queued or report the local capability failure; never route to cloud compute.
