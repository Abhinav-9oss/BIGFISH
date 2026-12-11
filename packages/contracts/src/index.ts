export type ServiceState = "online" | "not_configured" | "planned" | "degraded" | "verified" | "disabled" | "awaiting_configuration" | "ready";
export interface PlatformStatus {
  platform: "BIGFISH";
  stage: "foundation" | "private_alpha" | "beta" | "stable";
  services: { api: ServiceState; authentication: ServiceState; persistence: ServiceState; intelligence: ServiceState; providers: ServiceState; localModels: ServiceState; agents: ServiceState; memory: ServiceState };
}
export interface IntelligenceMessage { role: "system" | "user" | "assistant"; content: string; }
export interface IntelligenceRequest { messages: IntelligenceMessage[]; taskType?: "chat" | "analysis" | "coding" | "agent"; preferredMode?: "automatic" | "external" | "local"; }
export interface IntelligenceResponse { requestId: string; content: string; provider: string; model: string; }
export interface ProviderCapabilities { streaming: boolean; tools: boolean; vision: boolean; embeddings: boolean; }
export interface AgentTask { id: string; workspaceId: string; agentId: string; status: "queued" | "running" | "succeeded" | "failed" | "cancelled"; createdAt: string; }
export interface AuditEvent { id: string; actorId: string; action: string; resourceType: string; resourceId: string; createdAt: string; }

export type RuntimeAvailability = "available" | "not_configured" | "not_connected" | "unavailable";
export interface RuntimeCapabilityDescriptor {
  status: RuntimeAvailability;
  capabilities: string[];
  scope?: string;
  limitations?: string[];
  reason?: string;
}
export interface RuntimeStatusResponse {
  workspaceId: string;
  runtimes: {
    browserJavaScript: RuntimeCapabilityDescriptor;
    cloudLinux: RuntimeCapabilityDescriptor;
    deviceRuntime: RuntimeCapabilityDescriptor;
  };
  updatedAt: string;
}
