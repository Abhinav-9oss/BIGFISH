/**
 * Domain-level persistence contracts.
 *
 * Implementations own transactions, concurrency control, and provider-specific
 * query semantics. Consumers depend only on these domain-level operations.
 */

export interface WorkspaceUserRecord {
  id: string;
  email: string;
  displayName: string | null;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
}

export interface WorkspaceMembershipRecord {
  workspaceId: string;
  userId: string;
  email: string;
  displayName: string | null;
  role: string;
}

export interface EnsurePersonalWorkspaceInput {
  userId: string;
  email: string;
  displayName: string | null;
}

export interface EnsurePersonalWorkspaceResult {
  user: WorkspaceUserRecord;
  workspace: WorkspaceRecord;
}

export interface WorkspaceRepository {
  ensurePersonalWorkspace(input: EnsurePersonalWorkspaceInput): Promise<EnsurePersonalWorkspaceResult>;
  findPersonalMembership(userId: string): Promise<WorkspaceMembershipRecord | null>;
}

/** A task carrying an active worker lease. Field names match the persisted task row. */
export interface ClaimedTask {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  title: string;
  input_json: string;
  attempt_count: number;
  max_attempts: number;
  worker_id: string;
  delegation_depth: number;
  parent_task_id: string | null;
}

export type TaskFailureOutcome = "retry_scheduled" | "failed" | "lease_lost";

/**
 * Provider-neutral task lifecycle port.
 *
 * Adapters must preserve atomic claim/lease ownership semantics and return
 * lease_lost rather than mutating a task whose worker lease is no longer valid.
 * Idempotency for delegated tasks is scoped to the parent task and delegation key.
 */
export interface TaskListRecord {
  id: string;
  agentId: string | null;
  title: string;
  status: string;
  priority: number;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  parentTaskId: string | null;
  delegatedByAgentId: string | null;
  delegationDepth: number;
  scheduleId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskEventRecord {
  id: string;
  eventType: string;
  payloadJson: string;
  createdAt: string;
}

export interface CreateTaskInput {
  id: string;
  workspaceId: string;
  agentId: string | null;
  title: string;
  inputJson: string;
  priority: number;
  actorId: string;
}

export interface CreatedTask {
  id: string;
  title: string;
  agentId: string | null;
  status: "queued";
  priority: number;
  attemptCount: 0;
  maxAttempts: 3;
}

export interface TaskRepository {
  listForWorkspace(workspaceId: string): Promise<TaskListRecord[]>;
  createForWorkspace(input: CreateTaskInput): Promise<CreatedTask | null>;
  listEventsForTask(workspaceId: string, taskId: string): Promise<TaskEventRecord[] | null>;
  claimNext(workspaceId: string, workerId: string, leaseSeconds?: number): Promise<ClaimedTask | null>;
  complete(task: ClaimedTask, result: unknown): Promise<boolean>;
  fail(task: ClaimedTask, errorCode: string): Promise<TaskFailureOutcome>;
  createDelegated(
    parent: ClaimedTask,
    agentId: string,
    title: string,
    instructions: string,
    delegationKey: string,
  ): Promise<string | null>;
  cancel(workspaceId: string, taskId: string, actorId: string): Promise<boolean>;
  retry(workspaceId: string, taskId: string, actorId: string): Promise<boolean>;
}


/** Agent data exposed to domain services; provider-specific JSON is normalized by adapters. */
export interface AgentRecord {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  role: string;
  status: "draft" | "active" | "paused";
  managerAgentId: string | null;
  allowDelegation: boolean;
}

export interface AgentDirectReport {
  id: string;
  name: string;
}

export interface AgentListRecord {
  id: string;
  name: string;
  description: string;
  role: string;
  status: "draft" | "active" | "paused";
  createdAt: string;
  managerAgentId: string | null;
  allowDelegation: boolean;
  allowScheduling: boolean;
  maxConcurrency: number;
}

export interface CreateAgentInput {
  id: string;
  workspaceId: string;
  /** Authenticated workspace member responsible for the creation audit event. */
  createdBy: string;
  name: string;
  description: string;
  role: string;
  managerAgentId: string | null;
  allowDelegation: boolean;
  allowScheduling: boolean;
  maxConcurrency: number;
}

export interface CreatedAgent {
  id: string;
  name: string;
  description: string;
  role: string;
  managerAgentId: string | null;
  allowDelegation: boolean;
  allowScheduling: boolean;
  maxConcurrency: number;
  status: "draft";
}

export interface AgentPolicy {
  allowDelegation: boolean;
  allowScheduling: boolean;
  maxConcurrency: number;
}

export type AgentPolicyUpdateResult = "updated" | "not_found" | "invalid_configuration" | "conflict";

/** Provider-neutral agent persistence for execution and authenticated management. */
export interface AgentRepository {
  get(workspaceId: string, agentId: string): Promise<AgentRecord | null>;
  listDirectReports(workspaceId: string, managerAgentId: string): Promise<AgentDirectReport[]>;
  listForWorkspace(workspaceId: string): Promise<AgentListRecord[]>;
  createForWorkspace(input: CreateAgentInput): Promise<CreatedAgent | null>;
  updatePolicy(workspaceId: string, agentId: string, actorId: string, policy: AgentPolicy): Promise<AgentPolicyUpdateResult>;
  setStatus(workspaceId: string, agentId: string, actorId: string, status: "active" | "paused"): Promise<boolean>;
}

export type AgentExecutionRepository = Pick<AgentRepository, "get" | "listDirectReports">;


export type UserMemorySource = "user_created" | "user_approved_summary" | "system";

export interface UserMemoryRecord {
  id: string;
  workspaceId: string;
  userId: string;
  memoryType: string;
  content: string;
  metadataJson: string;
  source: UserMemorySource;
  trainingConsent: boolean;
  createdAt: string;
  expiresAt: string | null;
}

export interface CreateUserMemoryInput {
  id: string;
  workspaceId: string;
  userId: string;
  memoryType: string;
  content: string;
  metadataJson: string;
  expiresAt: string | null;
}

export interface CreatedUserMemory {
  id: string;
  memoryType: string;
  content: string;
  metadataJson: string;
  source: "user_created";
  trainingConsent: false;
}

/**
 * User-owned memory persistence. Implementations must scope every read/delete
 * by both workspace and user. Creation and deletion record audit evidence
 * atomically with the corresponding memory mutation.
 */
export interface UserMemoryRepository {
  listForUser(workspaceId: string, userId: string): Promise<UserMemoryRecord[]>;
  createForUser(input: CreateUserMemoryInput): Promise<CreatedUserMemory>;
  deleteForUser(workspaceId: string, userId: string, memoryId: string): Promise<boolean>;
}


export interface ProjectRecord {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectInput {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  createdBy: string;
}

export interface CreatedProject {
  id: string;
  name: string;
  description: string;
  status: "active";
}

/** Workspace-scoped project persistence with creation audit evidence. */
export interface ProjectRepository {
  listForWorkspace(workspaceId: string): Promise<ProjectRecord[]>;
  createForWorkspace(input: CreateProjectInput): Promise<CreatedProject>;
}


export interface UsageModelIdentity {
  providerId: string;
  modelId: string;
}

export interface UsageBudgetSnapshot {
  enabled: boolean;
  dailyLimitUsd: number;
  perRequestLimitUsd: number;
  spendTodayUsd: number;
  reservedTodayUsd: number;
}

/** Provider-neutral usage and budget ledger. */
export interface UsageLedger {
  getWorkspaceUsage(workspaceId: string): Promise<{ spendTodayUsd: number }>;
  getBudgetSnapshot(workspaceId: string): Promise<UsageBudgetSnapshot>;
  reserve(workspaceId: string, reservationId: string, maximumCostUsd: number): Promise<boolean>;
  settle(
    workspaceId: string,
    reservationId: string,
    model: UsageModelIdentity,
    inputTokens: number,
    outputTokens: number,
    actualCostUsd: number,
  ): Promise<void>;
  release(workspaceId: string, reservationId: string): Promise<void>;
}


export interface PlatformStatusMetrics {
  workspaces: number;
  projects: number;
  agents: number;
  tasks: number;
  memories: number;
  tableCount: number;
}

/** Read-only database readiness and aggregate platform status. */
export interface PlatformStatusRepository {
  checkConnection(): Promise<void>;
  getMetrics(): Promise<PlatformStatusMetrics>;
}

export interface IntelligenceRequestRecord {
  id: string;
  status: string;
  resultJson: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateIntelligenceRequestInput {
  id: string;
  workspaceId: string;
  agentId: string;
  actorId: string;
  title: string;
  instructions: string;
  taskType: "chat" | "analysis" | "coding" | "agent";
  idempotency?: {
    key: string;
    requestHash: string;
    responseJson: string;
  };
}

export type CreateIntelligenceRequestResult =
  | { status: "created" }
  | { status: "agent_not_found" }
  | { status: "idempotency_record_unavailable" };

/** Atomic task + audit + outbox creation for authenticated intelligence requests. */
export interface IntelligenceRequestRepository {
  getForWorkspace(workspaceId: string, taskId: string): Promise<IntelligenceRequestRecord | null>;
  createForWorkspace(input: CreateIntelligenceRequestInput): Promise<CreateIntelligenceRequestResult>;
}

export interface AgentOsStatusAgent {
  id: string;
  name: string;
  description: string;
  role: string;
  status: string;
  createdAt: string;
  managerAgentId: string | null;
  allowDelegation: boolean;
  allowScheduling: boolean;
  maxConcurrency: number;
}

export interface AgentOsStatusTaskCounts {
  queued: number;
  running: number;
  succeeded: number;
  failed: number;
  cancelled: number;
}

export interface AgentOsStatusSchedule {
  id: string;
  agentId: string;
  title: string;
  intervalMinutes: number;
  nextRunAt: string;
  lastRunAt: string | null;
  status: string;
}

export interface AgentOsStatusRecentEvent {
  id: string;
  eventType: string;
  createdAt: string;
  title: string;
}

export interface AgentRuntimeHeartbeat {
  status: string;
  modelId: string | null;
  modelReady: boolean;
  availableMemoryMb: number | null;
  lastCheckedAt: string | null;
  lastErrorCode: string | null;
}

export interface AgentOsStatusSnapshot {
  agents: AgentOsStatusAgent[];
  tasks: AgentOsStatusTaskCounts;
  schedules: AgentOsStatusSchedule[];
  recentEvents: AgentOsStatusRecentEvent[];
  runtimeHeartbeat: AgentRuntimeHeartbeat | null;
}

/** Workspace-scoped Agent OS dashboard data plus the shared local-runtime heartbeat. */
export interface AgentOsStatusRepository {
  getWorkspaceStatus(workspaceId: string): Promise<AgentOsStatusSnapshot>;
}

export interface GlobalChatMessageRecord {
  id: string;
  userId: string;
  displayName: string;
  body: string;
  createdAt: string;
}

export interface ListGlobalChatInput {
  after: string | null;
  afterId: string;
  limit: number;
}

export type CreateGlobalChatMessageResult =
  | { status: "created"; message: GlobalChatMessageRecord }
  | { status: "rate_limited" }
  | { status: "daily_limit" };

export type ReportGlobalChatMessageResult =
  | "created"
  | "not_found"
  | "own_message"
  | "already_reported";

/** Global community chat with atomic per-user send limits and unique reports. */
export interface GlobalChatRepository {
  listMessages(input: ListGlobalChatInput): Promise<GlobalChatMessageRecord[]>;
  createMessage(input: {
    id: string;
    userId: string;
    displayName: string;
    body: string;
  }): Promise<CreateGlobalChatMessageResult>;
  reportMessage(
    messageId: string,
    reporterId: string,
    reason: "spam" | "harassment" | "unsafe" | "other",
  ): Promise<ReportGlobalChatMessageResult>;
}

export interface ScheduleRecord {
  id: string;
  agentId: string;
  agentName: string;
  title: string;
  intervalMinutes: number;
  nextRunAt: string;
  lastRunAt: string | null;
  status: string;
  createdAt: string;
}

export interface CreateScheduleInput {
  id: string;
  workspaceId: string;
  agentId: string;
  createdBy: string;
  title: string;
  instructions: string;
  intervalMinutes: number;
}

export interface CreatedSchedule {
  id: string;
  agentId: string;
  title: string;
  intervalMinutes: number;
  status: "active";
}

export type ScheduleCreationResult =
  | { status: "created"; schedule: CreatedSchedule }
  | { status: "active_agent_not_found" }
  | { status: "scheduling_not_allowed" }
  | { status: "agent_changed" };

/** Workspace-scoped recurring schedule management. */
export interface ScheduleRepository {
  listForWorkspace(workspaceId: string): Promise<ScheduleRecord[]>;
  createForWorkspace(input: CreateScheduleInput): Promise<ScheduleCreationResult>;
  setStatus(workspaceId: string, scheduleId: string, status: "active" | "paused"): Promise<boolean>;
}


export interface BrowserSessionRecord {
  id: string;
  runtimeSessionId: string;
  expiresAt: string;
  hardExpiresAt: string;
}

export interface ReserveBrowserSessionInput {
  id: string;
  workspaceId: string;
  userId: string;
  provisionalRuntimeSessionId: string;
  expiresAt: string;
  hardExpiresAt: string;
  maxActiveSessions: number;
}

/** Tenant-scoped durable metadata for isolated remote browser sessions. */
export interface BrowserSessionRepository {
  pruneExpired(): Promise<number>;
  reserveForUser(input: ReserveBrowserSessionInput): Promise<boolean>;
  setRuntimeSession(
    workspaceId: string,
    userId: string,
    sessionId: string,
    runtimeSessionId: string,
    expiresAt: string,
    hardExpiresAt: string,
  ): Promise<boolean>;
  getForUser(workspaceId: string, userId: string, sessionId: string): Promise<BrowserSessionRecord | null>;
  deleteForUser(workspaceId: string, userId: string, sessionId: string): Promise<boolean>;
  touchForUser(workspaceId: string, userId: string, sessionId: string, idleExpiresAt: string): Promise<boolean>;
}


export interface BeginIdempotencyInput {
  id: string;
  workspaceId: string;
  key: string;
  requestHash: string;
  expiresAt: string;
}

export type BeginIdempotencyResult =
  | { status: "started" }
  | { status: "in_progress" }
  | { status: "replay"; responseJson: string }
  | { status: "key_conflict" }
  | { status: "failed" };

/** Workspace-scoped request idempotency with hash-bound replay protection. */
export interface IdempotencyStore {
  begin(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult>;
  complete(workspaceId: string, key: string, requestHash: string, responseJson: string): Promise<boolean>;
  fail(workspaceId: string, key: string, requestHash: string): Promise<boolean>;
  expire(): Promise<number>;
}

export interface AppendOutboxEventInput {
  id: string;
  workspaceId: string;
  eventType: string;
  eventVersion: number;
  aggregateType: string;
  aggregateId: string;
  payloadJson: string;
}

export interface ClaimedOutboxEvent {
  id: string;
  workspaceId: string;
  eventType: string;
  eventVersion: number;
  aggregateType: string;
  aggregateId: string;
  payloadJson: string;
  attemptCount: number;
  claimToken: string;
}

/**
 * Durable at-least-once outbox delivery. Consumers must be idempotent.
 * append() writes an independent event. Aggregate adapters must include their
 * outbox insert in the same provider transaction as the aggregate mutation;
 * wiring those producers is a separate integration step.
 */
export interface OutboxStore {
  append(input: AppendOutboxEventInput): Promise<boolean>;
  claimReady(workerId: string, limit: number, leaseSeconds: number): Promise<ClaimedOutboxEvent[]>;
  markPublished(eventId: string, claimToken: string): Promise<boolean>;
  retry(
    eventId: string,
    claimToken: string,
    errorCode: string,
    delaySeconds: number,
    maxAttempts: number,
  ): Promise<"retry_scheduled" | "dead_lettered" | "lease_lost">;
}
