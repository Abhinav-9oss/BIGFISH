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
