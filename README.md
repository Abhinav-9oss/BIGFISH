# BIGFISH

An independent AI platform foundation.

## Build principles

- Build the platform before training or fine-tuning models.
- Keep the intelligence orchestration layer independent from model providers.
- Never require end users to supply provider API keys.
- Keep provider credentials server-side and enforce quotas and cost controls.
- Design local-model support as a pluggable runtime.
- Treat memory, agent execution, permissions, and auditability as core platform services.

## Initial architecture

- `apps/web`: React + TypeScript OS-style workspace.
- `apps/api`: Cloudflare Worker API foundation.
- `packages/contracts`: shared API contracts and domain types.
- `docs/architecture`: architecture decisions and phased roadmap.

## Status

Phase 1: repository and application foundation. Provider integrations, persistent storage, authentication, local inference, and model training are intentionally staged behind explicit configuration and security work.

## Development

The web application and API are separate deployable units. See each app's README for local development and deployment requirements.
