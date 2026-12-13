# BIGFISH Local AI Runtime (free, self-hosted)

This service connects BIGFISH's Cloudflare Worker to an Ollama model running on a computer you control. It has no paid AI API fallback and uses no model-provider API key.

## Requirements

- A computer that can remain powered on and connected to the internet.
- Docker Engine + Docker Compose.
- Enough RAM and disk for the chosen Ollama model. The default `qwen2.5:3b` model download is several GB; CPU inference may be slow.
- A free Cloudflare Tunnel for a stable HTTPS route to the runtime.

A school Chromebook is not a suitable always-on inference host. Cloudflare's scheduled Worker can run while the Chromebook is off, but the model host must stay online.

## Setup

1. Copy `.env.runtime.example` to `.env`.
2. Generate a long random `LOCAL_RUNTIME_TOKEN` and keep it private.
3. Create a Cloudflare Tunnel in the Cloudflare dashboard. Configure its public hostname to forward to `http://runtime:8788` from this Compose network (or run cloudflared separately with a private network route).
4. Put the tunnel token in `CLOUDFLARE_TUNNEL_TOKEN`.
5. Start with `docker compose -f docker-compose.runtime.yml up -d`.
6. Set these secrets on the BIGFISH API Worker using the Cloudflare dashboard or Wrangler secrets: `LOCAL_RUNTIME_URL` (the HTTPS tunnel hostname), `LOCAL_RUNTIME_TOKEN` (same secret), and `LOCAL_MODEL_ID` (exact Ollama model tag).
7. Redeploy the BIGFISH API Worker. The scheduled worker checks runtime health every five minutes and will not use any paid provider if the runtime is offline.

## Security

- The runtime requires a bearer token for both health and inference.
- The token is not baked into the image or committed to source control.
- The runtime only accepts model IDs from `LOCAL_MODEL_IDS`.
- Request bodies and concurrency are bounded.
- Expose the service through HTTPS/Tunnel only; do not port-forward 8788 directly to the public internet.
- The BIGFISH Worker must use the exact same token and model ID.


## Durable recovery host

The runtime container stores logical runtime and terminal-session checkpoints under `CHECKPOINT_DIR` (default `/var/lib/bigfish`). Docker Compose mounts this directory as the named `bigfish_runtime_state` volume, so it survives replacement or restart of the runtime container.

Authenticated endpoints:

- `GET/POST /v1/checkpoints/runtime` — persist and restore runtime ID, model IDs, queued task IDs and online/offline status.
- `GET /v1/terminal/sessions` — list saved logical terminal sessions.
- `GET/POST /v1/terminal/sessions/:sessionId/checkpoint` — save or restore one terminal session.

The web client wrapper in `apps/web/src/terminal-session-client.ts` uses the shared `TerminalCheckpointAdapter` and `RuntimeCheckpointAdapter` to validate these payloads.

On host restart the runtime is marked offline until Ollama health succeeds. Saved terminal sessions are marked interrupted, while completed output and last-known command metadata are preserved. Queue IDs are deduplicated.

**Scope boundary:** this host persists terminal-session state; it is not an interactive shell/PTY executor. BIGFISH does not currently include a terminal emulator or safe command-execution service, so no shell command is executed by these endpoints. Restoring a terminal session restores its metadata and output, not a live process, open file descriptors or environment variables.

The host uses atomic file replacement and restrictive file permissions. Keep the checkpoint volume on durable storage and back it up if its contents matter. The runtime token remains required for every endpoint.
