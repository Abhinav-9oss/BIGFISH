# @bigfish/runtime

Provider-independent compute runtime contracts for BIGFISH.

## Responsibilities

- Describe hosted, device and browser execution providers using a common capability model.
- Select providers against execution, region, resource, payment-method and hard-cost-ceiling policies.
- Validate worker resource requests before provisioning.
- Define provider adapter, worker control-plane and durable checkpoint interfaces.

## Security and cost boundaries

- Provider credentials stay in server-side secret managers; worker specifications carry secret **references**, never secret values.
- Free-only selection requires a verified zero-dollar ceiling, no mandatory payment method and a hard spending cap.
- Providers that sleep, lack Docker, or cannot meet the required background execution capability are not eligible for a persistent hosted worker.
- The package does not provision infrastructure automatically. A provider adapter must be explicitly configured and authorized by the operator.
- Task checkpoints remain in BIGFISH-owned persistent storage. Provider disks are disposable caches, not the source of truth.

## First hosted worker

The first provider integration should implement `RuntimeProviderAdapter` and the outbound `RuntimeWorkerControlPlane` protocol. The worker must initiate authenticated outbound HTTPS connections; no public inbound admin port is required. Deployment remains blocked until provider pricing, payment requirements, region, resource limits and a hard spending ceiling are verified.
