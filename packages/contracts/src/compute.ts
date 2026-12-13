export type ComputeNodeType = "browser" | "native" | "volunteer";
export type ComputeTaskClass = "private_local" | "volunteer_safe" | "public_batch";
export type ComputeNodeState = "online" | "offline" | "paused" | "revoked";

export interface ComputeNodeCapabilities {
  taskClasses: ComputeTaskClass[];
  modelIds: string[];
  webgpu: boolean;
  wasm: boolean;
  memoryMb: number;
  concurrency: number;
  sandboxVersion?: string;
}

export interface ComputeNode {
  id: string;
  ownerId: string;
  workspaceId: string;
  type: ComputeNodeType;
  state: ComputeNodeState;
  lastSeenAt: string;
  capabilities: ComputeNodeCapabilities;
  volunteerConsent: boolean;
  sandboxVerified: boolean;
}

export interface ComputeTaskRequirements {
  taskClass: ComputeTaskClass;
  modelId?: string;
  minMemoryMb?: number;
  requiresWebGPU?: boolean;
  allowVolunteer?: boolean;
  ownerId: string;
}

export type NodeProtocolMessage =
  | { version: 1; type: "node.register"; node: Omit<ComputeNode, "state" | "lastSeenAt"> }
  | { version: 1; type: "node.heartbeat"; nodeId: string; availableSlots: number }
  | { version: 1; type: "task.offer"; taskId: string; leaseId: string; taskClass: ComputeTaskClass; modelId?: string; expiresAt: string }
  | { version: 1; type: "task.accept" | "task.reject"; taskId: string; leaseId: string }
  | { version: 1; type: "task.progress"; taskId: string; leaseId: string; checkpointId?: string }
  | { version: 1; type: "task.complete" | "task.fail"; taskId: string; leaseId: string; resultRef?: string; errorCode?: string }
  | { version: 1; type: "node.pause" | "node.revoke"; nodeId: string };

export function isNodeEligible(node: ComputeNode, task: ComputeTaskRequirements): boolean {
  if (node.state !== "online" || node.capabilities.concurrency < 1) return false;
  if (node.capabilities.memoryMb < (task.minMemoryMb ?? 0)) return false;
  if (task.modelId && !node.capabilities.modelIds.includes(task.modelId)) return false;
  if (task.requiresWebGPU && !node.capabilities.webgpu) return false;
  if (!node.capabilities.taskClasses.includes(task.taskClass)) return false;

  if (node.type === "volunteer") {
    // Fail closed until BIGFISH ships a server-attested sandbox runtime and
    // a task-offer protocol that only carries sanitized public workloads.
    // Client-advertised sandboxVersion is never proof of isolation.
    return false;
  }

  if (task.taskClass === "private_local") return node.ownerId === task.ownerId;
  return true;
}

export function selectComputeNode(
  nodes: ComputeNode[],
  task: ComputeTaskRequirements,
): ComputeNode | null {
  const priority: Record<ComputeNodeType, number> = { browser: 0, native: 1, volunteer: 2 };
  return nodes
    .filter((node) => isNodeEligible(node, task))
    .sort((a, b) => priority[a.type] - priority[b.type] ||
      Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))[0] ?? null;
}

export function hasNodeCapacity(node: ComputeNode, activeLeases: number): boolean {
  if (!Number.isFinite(activeLeases) || activeLeases < 0) return false;
  return activeLeases < Math.max(1, Math.min(4, Math.floor(node.capabilities.concurrency)));
}
