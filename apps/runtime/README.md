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
2. Generate a long random `LOCAL_RUNTIME_TOKEN` and a separate random `TERMINAL_TICKET_SECRET` (at least 32 characters each); keep both private.
3. Create a Cloudflare Tunnel in the Cloudflare dashboard. Configure its public hostname to forward to `http://runtime:8788` from this Compose network (or run cloudflared separately with a private network route).
4. Put the tunnel token in `CLOUDFLARE_TUNNEL_TOKEN`.
5. Start with `docker compose -f docker-compose.runtime.yml up -d`.
6. Set these secrets on the BIGFISH API Worker using the Cloudflare dashboard or Wrangler secrets: `LOCAL_RUNTIME_URL` (the HTTPS tunnel hostname), `LOCAL_RUNTIME_TOKEN` (same secret), `TERMINAL_TICKET_SECRET` (same ticket-signing secret used by the runtime), and `LOCAL_MODEL_ID` (exact Ollama model tag).
7. Redeploy the BIGFISH API Worker. The scheduled worker checks runtime health every five minutes and will not use any paid provider if the runtime is offline.

## Security

- Runtime HTTP health, inference and checkpoint endpoints require the private bearer token. The WebSocket endpoint instead requires a scoped, signed, one-use terminal ticket.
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

On host restart the runtime is marked offline until Ollama health succeeds. Saved terminal sessions are marked interrupted, while completed output, command IDs, exit codes and bounded command history are preserved. The authenticated API checkpoint route derives workspace identity from the verified AUTHCORE session and injects it into each runtime request; the runtime stores and reads terminal checkpoints by the composite workspace/session key. The WebSocket ready event returns restored output and command history, reports an interruption once, then clears the interruption marker. Completed command IDs and results remain durable, so retrying an already completed command returns its prior result instead of running it again. Queue IDs are deduplicated.

**Phase 4 first executor slice:** the runtime now exposes a workspace-scoped restricted command executor through `POST /v1/terminal/execute` and a workspace-filtered session list through `GET /v1/terminal/sessions?workspaceId=...`. The API Worker verifies the AUTHCORE session and derives the workspace ID before forwarding requests with the private runtime bearer token. The browser never receives that service token. The browser terminal supports `help`, `pwd`, `ls`, `cat`, `mkdir`, `touch`, `write`, `echo`, `date` and `whoami`. It deliberately does not invoke a shell, evaluate operators, run arbitrary binaries, install packages or access the network. Command IDs are persisted and deduplicated; workspaces are separate directories under the durable checkpoint volume. The browser now connects through a short-lived, signed, one-use WebSocket ticket. The API Worker verifies the AUTHCORE session, binds the ticket to the user, workspace, terminal session and exact browser origin, then forwards the upgrade with the signed ticket; the browser WebSocket never receives or forwards the runtime bearer token. The runtime verifies the HMAC ticket, consumes its nonce once, enforces bounded text frames and command rate limits, and executes only the same restricted command allowlist. This is a real-time command transport, **not a PTY or general-purpose shell**. Process-level sandboxing remains a subsequent Phase 4 task. Session recovery restores output and metadata; it never claims that an interrupted process is still alive or automatically reruns it.

The host uses atomic file replacement and restrictive file permissions. The runtime Compose service is configured with a read-only root filesystem, dropped Linux capabilities, no-new-privileges, PID/CPU/memory limits and a bounded temporary filesystem. It exposes its port only to the Compose network; do not publish it directly. Keep the checkpoint volume on durable storage and back it up if its contents matter. Keep the runtime bearer token private for HTTP service calls. WebSocket connections use the separate short-lived signed ticket.
