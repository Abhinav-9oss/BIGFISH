/**
 * Domain-level workspace persistence contract.
 *
 * The application depends on this interface rather than a database vendor.
 * Provider adapters translate these operations to D1, PostgreSQL, or another
 * relational store without exposing SQL or provider SDK types to callers.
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
 * Implementations must preserve atomic claim and lease ownership semantics.
 * A worker whose lease has expired must not complete or fail that task.
 * maxConcurrentTasks bounds active tasks claimed by one worker identity.
 */

export interface TaskSummaryRecord {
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

export interface TaskDetailRecord {
  id: string;
  status: string;
  resultJson: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskEventRecord {
  id: string;
  eventType: string;
  payloadJson: string;
  createdAt: string;
}

export type TaskCreateEventType = "task.created" | "intelligence.request_queued";

export interface CreateTaskInput {
  id: string;
  workspaceId: string;
  agentId: string | null;
  title: string;
  inputJson: string;
  priority: number;
  actorId: string;
  eventType: TaskCreateEventType;
  eventPayloadJson: string;
  agentMustBeActive: boolean;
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

/** Workspace-scoped task management and worker lifecycle persistence. */
export interface TaskRepository {
  listForWorkspace(workspaceId: string): Promise<TaskSummaryRecord[]>;
  getForWorkspace(workspaceId: string, taskId: string): Promise<TaskDetailRecord | null>;
  listEvents(workspaceId: string, taskId: string): Promise<TaskEventRecord[] | null>;
  createForWorkspace(input: CreateTaskInput): Promise<CreatedTask | null>;
  claimNext(workspaceId: string, workerId: string, leaseSeconds?: number, maxConcurrentTasks?: number): Promise<ClaimedTask | null>;
  complete(task: ClaimedTask, result: unknown): Promise<boolean>;
  fail(task: ClaimedTask, errorCode: string): Promise<TaskFailureOutcome>;
  createDelegated(parent: ClaimedTask, agentId: string, title: string, instructions: string, delegationKey: string): Promise<string | null>;
  cancel(workspaceId: string, taskId: string, actorId: string): Promise<boolean>;
  retry(workspaceId: string, taskId: string, actorId: string): Promise<boolean>;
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



export interface AgentOSAgentStatusRecord {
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

export interface AgentOSTaskStatusCount {
  status: string;
  total: number;
}

export interface AgentOSRecentEventRecord {
  id: string;
  eventType: string;
  createdAt: string;
  title: string;
}

export interface AgentOSScheduleStatusRecord {
  id: string;
  agentId: string;
  title: string;
  intervalMinutes: number;
  nextRunAt: string;
  lastRunAt: string | null;
  status: string;
}

export interface AgentOSWorkspaceSnapshot {
  agents: AgentOSAgentStatusRecord[];
  taskCounts: AgentOSTaskStatusCount[];
  recentEvents: AgentOSRecentEventRecord[];
  schedules: AgentOSScheduleStatusRecord[];
}

/** Workspace-scoped Agent OS dashboard data, independent of the database provider. */
export interface AgentOSStatusRepository {
  getWorkspaceSnapshot(workspaceId: string): Promise<AgentOSWorkspaceSnapshot>;
}
