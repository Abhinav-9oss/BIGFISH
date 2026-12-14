# Legacy outbound worker — disabled in local-only BIGFISH

This package is retained for historical reference only. The BIGFISH API no longer exposes the `/v1/worker/*` service-to-service execution routes, and the active product does not accept external worker processes.

BIGFISH Agent OS executes model inference and task work only in the user's active browser device using the local Qwen3 Web Worker. Do not start or deploy this package; it cannot connect to the active API.

The current browser runtime requires the BIGFISH tab/PWA to remain open and the device awake. There is no remote worker, cloud compute, hosted model fallback or volunteer execution path.
