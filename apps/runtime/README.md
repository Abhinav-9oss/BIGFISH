# Legacy self-hosted Ollama bridge — not used by BIGFISH Agent OS

BIGFISH's active AI execution path is browser-local Qwen inference. This Docker/Ollama bridge is retained only as legacy source for reference and is not connected to the production API.

Do not deploy this bridge, create a Cloudflare Tunnel for it, or configure `LOCAL_RUNTIME_URL`, `LOCAL_RUNTIME_TOKEN` or `LOCAL_MODEL_ID` on the BIGFISH Worker. Hosted or remote inference is outside the current product architecture.

For the active runtime, open BIGFISH AI Studio, load Qwen3 on the current device, and start the local browser task runner. The browser must remain open and awake. No model API key or remote model host is used.
