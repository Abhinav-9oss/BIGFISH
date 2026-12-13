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
export interface TaskRepository {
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
