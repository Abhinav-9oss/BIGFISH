# BIGFISH architecture overview

## Objective
Build an independent AI platform whose own control plane coordinates external model providers, local models, agents, memory and tools. Provider APIs are implementation details behind a stable BIGFISH interface; they are not the product itself.

## Logical layers
1. Experience layer — OS-style web workspace, sessions, projects and administration.
2. Platform API — authentication, workspace boundaries, policy enforcement, persistence and audit.
3. Intelligence control plane — request normalization, task classification, model routing, context assembly, tool planning and response validation.
4. Execution plane — external provider adapters, local inference adapters, agent workers and scheduled jobs.
5. Knowledge plane — user/workspace memory, retrieval, embeddings, evaluation datasets and model-training datasets.

## Provider access without user API keys
End users authenticate to BIGFISH, not to each model vendor. BIGFISH-operated server-side provider credentials are stored as managed secrets and never returned to the browser. The service must enforce per-account quotas, rate limits, spend ceilings, abuse controls, provider terms and clear availability limits. This is not a promise of unlimited or cost-free third-party inference.

## Local AI
The local-model interface is a pluggable runtime contract. The first implementation can target a separately hosted inference service; browser or device inference can be evaluated later. Model downloads and inference must be subject to device capability, licensing and safety review.

## Training and learning
Future learning infrastructure should support dataset provenance, consent and retention policies, evaluation suites, experiment tracking, model registry/versioning and rollback. User conversations must not silently become training data.

## Build order
Platform shell and contracts → identity and persistence → intelligence orchestration → provider gateway → local runtime → agent execution → memory and evaluation → training workflows.
