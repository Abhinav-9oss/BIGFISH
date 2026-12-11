# Self-hosted local inference runtime

BIGFISH does not enable a paid external model provider as a default or fallback. The scheduled agent worker accepts only a platform-operator-configured, self-hosted local runtime.

## Worker configuration

Configure these values on the `bigfish-api` Worker:

- `LOCAL_RUNTIME_URL`: HTTPS base URL of the runtime.
- `LOCAL_RUNTIME_TOKEN`: bearer token, added as a Worker secret.
- `LOCAL_MODEL_ID`: exact model identifier returned by the health endpoint.

Do not put the token in source control, frontend variables, build logs or the browser.

## Required HTTP contract

### Health

`GET /health`

Request header: `Authorization: Bearer <token>`

Response:

```json
{
  "ready": true,
  "modelIds": ["local-model-id"],
  "availableMemoryMb": 4096
}
```

The runtime must return `ready: true` and include the configured model ID before BIGFISH claims any queued task.

### Inference

`POST /v1/chat/completions`

Request body:

```json
{
  "model": "local-model-id",
  "messages": [
    { "role": "system", "content": "..." },
    { "role": "user", "content": "..." }
  ],
  "max_tokens": 1200,
  "stream": false
}
```

Return an OpenAI-compatible chat-completions response with a non-empty assistant message and verifiable `usage.prompt_tokens` and `usage.completion_tokens` fields. The runtime must enforce `max_tokens`; BIGFISH rejects responses without verified usage metadata.

## Scheduling and safety

The Worker checks the D1 task queue every five minutes and processes at most one task in each of up to three workspaces per tick. D1 leases prevent two workers from owning the same task simultaneously. If the runtime is not configured or its health check fails, the worker does not claim tasks.

The worker never falls back to Workers AI, OpenAI, Anthropic, Gemini or another hosted model. Local inference has no third-party per-token API charge, but the machine and hosting used to operate the self-hosted runtime may still consume resources or have costs. Cloudflare plan limits also continue to apply.
