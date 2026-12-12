# BIGFISH Outbound Worker Agent

A small Node.js 20+ worker that connects outward to BIGFISH over HTTPS. It does not expose an inbound port, does not provision infrastructure, and has no paid-provider fallback.

## What it does

- Authenticates with a dedicated worker bearer token and a configured workspace scope.
- Claims one task at a time using a 90-second lease.
- Sends the task to an Ollama-compatible local model endpoint.
- Renews the lease while inference is running.
- Saves the model output as a versioned BIGFISH checkpoint before completing the task.
- Resumes from a saved inference checkpoint after a worker restart.
- Fails/retries tasks through BIGFISH's existing task state machine.

## Configuration

Copy `.env.example` and set:

- `BIGFISH_API_URL`: BIGFISH API origin (HTTPS required outside loopback).
- `BIGFISH_WORKSPACE_ID`: exact workspace ID allowed by the API worker configuration.
- `BIGFISH_WORKER_ID`: stable ID for this worker, 3-54 safe characters.
- `BIGFISH_WORKER_TOKEN`: random secret of at least 32 characters. Configure the same value as the Cloudflare Worker secret `WORKER_AGENT_TOKEN`.
- `LOCAL_RUNTIME_URL`: Ollama-compatible runtime origin (HTTPS required outside loopback).
- `LOCAL_RUNTIME_TOKEN`: runtime bearer token.
- `LOCAL_MODEL_ID`: exact model tag.

The API also needs `WORKER_AGENT_WORKSPACE_ID` set to the same workspace ID. Both API settings are secrets/configuration and are not committed. Use a secret manager; never paste tokens into source control.

## Run

```sh
npm install
npm run check --workspace @bigfish/worker-agent
npm run test --workspace @bigfish/worker-agent
node apps/worker-agent/src/main.mjs
```

The process polls every five seconds when idle and handles one task at a time. Stop with Ctrl+C.

## Safety and deployment boundary

This is a worker agent, not a provider adapter. It must be hosted only on a machine/runtime you control. No provider is selected or provisioned by this package. The API endpoint is not live until the dependent API change is reviewed and deployed. Do not deploy or start it with a paid service unless the strict zero-cost policy has been independently verified and explicitly approved. A Chromebook can run it only while awake and connected; it is not an always-on host.
