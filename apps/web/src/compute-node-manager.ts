const NODE_STORAGE_KEY = "bigfish.compute.browser-node.v1";
const MODEL_ID = "onnx-community/Qwen3-0.6B-ONNX";
type NavigatorWithMemory = Navigator & { deviceMemory?: number };

function createNodeId(): string {
  const created = crypto.randomUUID();
  try { localStorage.setItem(NODE_STORAGE_KEY, created); } catch { /* private browsing may block storage */ }
  return created;
}

function getNodeId(): string {
  try {
    const existing = localStorage.getItem(NODE_STORAGE_KEY);
    if (existing && /^[a-z0-9-]{12,80}$/i.test(existing)) return existing;
  } catch { /* use an ephemeral node ID when storage is unavailable */ }
  return createNodeId();
}

async function register(apiBase: string, token: string, nodeId: string): Promise<Response> {
  const nav = navigator as NavigatorWithMemory;
  return fetch(apiBase + "/v1/compute/nodes/register", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      nodeId,
      nodeType: "browser",
      volunteerConsent: false,
      capabilities: {
        taskClasses: ["private_local", "public_batch"],
        modelIds: [MODEL_ID],
        webgpu: "gpu" in navigator,
        wasm: typeof WebAssembly !== "undefined",
        memoryMb: typeof nav.deviceMemory === "number" ? Math.round(nav.deviceMemory * 1024) : 0,
        concurrency: 1,
      },
    }),
  });
}

export async function registerBrowserComputeNode(apiBase: string, token: string): Promise<string> {
  let nodeId = getNodeId();
  let response = await register(apiBase, token, nodeId);
  let result = await response.json().catch(() => ({})) as { error?: string; nodeId?: string };
  if (response.status === 409 && result.error === "COMPUTE_NODE_ID_CONFLICT") {
    nodeId = createNodeId();
    response = await register(apiBase, token, nodeId);
    result = await response.json().catch(() => ({})) as { error?: string; nodeId?: string };
  }
  if (!response.ok || result.nodeId !== nodeId) {
    throw new Error(result.error || "Could not register this browser compute node.");
  }
  return nodeId;
}

export class ComputeNodeActionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "ComputeNodeActionError";
  }
}

export async function sendComputeNodeAction(
  apiBase: string,
  token: string,
  nodeId: string,
  action: "heartbeat" | "pause" | "revoke",
): Promise<void> {
  const response = await fetch(apiBase + "/v1/compute/nodes/" + encodeURIComponent(nodeId) + "/" + action, {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string };
    const code = result.error || "COMPUTE_NODE_UPDATE_FAILED";
    throw new ComputeNodeActionError(code, response.status, code);
  }
}
