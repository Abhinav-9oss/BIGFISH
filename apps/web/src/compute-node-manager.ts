const NODE_STORAGE_KEY = "bigfish.compute.browser-node.v1";
const MODEL_ID = "onnx-community/Qwen3-0.6B-ONNX";

type NavigatorWithMemory = Navigator & { deviceMemory?: number };

function getNodeId(): string {
  const existing = localStorage.getItem(NODE_STORAGE_KEY);
  if (existing && /^[a-z0-9-]{12,80}$/i.test(existing)) return existing;
  const created = crypto.randomUUID();
  localStorage.setItem(NODE_STORAGE_KEY, created);
  return created;
}

export async function registerBrowserComputeNode(
  apiBase: string,
  token: string,
): Promise<string> {
  const nodeId = getNodeId();
  const nav = navigator as NavigatorWithMemory;
  const response = await fetch(apiBase + "/v1/compute/nodes/register", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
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
  const result = await response.json().catch(() => ({})) as { error?: string; nodeId?: string };
  if (!response.ok || result.nodeId !== nodeId) {
    throw new Error(result.error || "Could not register this browser compute node.");
  }
  return nodeId;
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
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(result.error || "Compute node update failed.");
  }
}
