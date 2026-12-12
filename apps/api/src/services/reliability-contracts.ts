export type TenantRole = "owner" | "admin" | "member" | "viewer";

export interface TenantContext {
  readonly userId: string;
  readonly workspaceId: string;
  readonly role: TenantRole;
}

export interface RequestContext {
  readonly requestId: string;
  readonly tenant: TenantContext;
}

export interface BeginIdempotencyInput {
  readonly tenant: TenantContext;
  readonly key: string;
  readonly requestHash: string;
  readonly ttlSeconds?: number;
}

export type BeginIdempotencyResult =
  | { readonly kind: "started"; readonly recordId: string }
  | { readonly kind: "replay"; readonly response: unknown }
  | { readonly kind: "in_progress" }
  | { readonly kind: "conflict" }
  | { readonly kind: "failed" };

export interface IdempotencyStore {
  begin(input: BeginIdempotencyInput): Promise<BeginIdempotencyResult>;
  complete(tenant: TenantContext, key: string, reservationId: string, response: unknown): Promise<boolean>;
  fail(tenant: TenantContext, key: string, reservationId: string, errorCode: string): Promise<boolean>;
  deleteExpired(limit?: number): Promise<number>;
}

export interface OutboxEventInput {
  readonly id: string;
  readonly tenant: TenantContext;
  readonly eventType: string;
  readonly eventVersion: number;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ClaimedOutboxEvent {
  readonly id: string;
  readonly workspaceId: string;
  readonly eventType: string;
  readonly eventVersion: number;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
  readonly attemptCount: number;
  readonly claimToken: string;
}

export interface OutboxStore {
  prepareAppend(event: OutboxEventInput): D1PreparedStatement;
  append(event: OutboxEventInput): Promise<void>;
  claimPending(limit?: number, leaseSeconds?: number): Promise<ClaimedOutboxEvent[]>;
  markPublished(eventId: string, claimToken: string): Promise<boolean>;
  recordFailure(eventId: string, claimToken: string, errorCode: string, retryAfterSeconds?: number): Promise<boolean>;
}

export interface EventPublisher {
  publish(event: ClaimedOutboxEvent): Promise<void>;
}

export interface ReliabilityServices {
  readonly idempotency: IdempotencyStore;
  readonly outbox: OutboxStore;
}
