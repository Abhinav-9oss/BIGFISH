import type { ClaimedOutboxEvent, OutboxStore } from "@bigfish/contracts";

export interface OutboxDeliverySink {
  deliver(event: ClaimedOutboxEvent): Promise<void>;
}

export interface OutboxDrainResult {
  claimed: number;
  published: number;
  retryScheduled: number;
  deadLettered: number;
  leaseLost: number;
}

/** Only explicitly reviewed event contracts may cross the internal delivery boundary. */
function validateEvent(event: ClaimedOutboxEvent): void {
  if (event.eventType !== "intelligence.request_queued" || event.eventVersion !== 1 ||
      event.aggregateType !== "task" || !event.aggregateId) {
    throw new Error("OUTBOX_EVENT_UNSUPPORTED");
  }
  let payload: unknown;
  try { payload = JSON.parse(event.payloadJson); } catch { throw new Error("OUTBOX_PAYLOAD_INVALID"); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("OUTBOX_PAYLOAD_INVALID");
  }
  const value = payload as Record<string, unknown>;
  if (value.taskId !== event.aggregateId || typeof value.agentId !== "string" ||
      !value.agentId || !["chat", "analysis", "coding", "agent"].includes(String(value.taskType)) ||
      Object.keys(value).some((key) => !["taskId", "agentId", "taskType"].includes(key))) {
    throw new Error("OUTBOX_PAYLOAD_INVALID");
  }
}

/**
 * At-least-once dispatcher. A sink must deduplicate by event.id because a
 * successful delivery followed by a lost lease can legitimately be repeated.
 */
export async function drainOutbox(
  store: OutboxStore,
  sink: OutboxDeliverySink,
  workerId: string,
  limit = 20,
): Promise<OutboxDrainResult> {
  const events = await store.claimReady(workerId, limit, 45);
  const result: OutboxDrainResult = {
    claimed: events.length, published: 0, retryScheduled: 0, deadLettered: 0, leaseLost: 0,
  };

  for (const event of events) {
    try {
      validateEvent(event);
      await sink.deliver(event);
      if (await store.markPublished(event.id, event.claimToken)) result.published += 1;
      else result.leaseLost += 1;
    } catch (error) {
      const code = error instanceof Error ? error.message : "DELIVERY_FAILED";
      const safeCode = /^[A-Z0-9_.-]{1,80}$/.test(code) ? code : "DELIVERY_FAILED";
      const delay = Math.min(3600, 15 * 2 ** Math.min(Math.max(event.attemptCount - 1, 0), 8));
      const outcome = await store.retry(event.id, event.claimToken, safeCode, delay, 8);
      if (outcome === "retry_scheduled") result.retryScheduled += 1;
      else if (outcome === "dead_lettered") result.deadLettered += 1;
      else result.leaseLost += 1;
    }
  }
  return result;
}

interface ServiceBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** Cloudflare Service Binding adapter; the delivery contract remains provider-neutral. */
export class ServiceBindingOutboxSink implements OutboxDeliverySink {
  constructor(private readonly binding: ServiceBinding, private readonly secret: string) {
    if (!secret || secret.length < 32 || secret.length > 512) {
      throw new Error("OUTBOX_DELIVERY_SECRET_INVALID");
    }
  }

  async deliver(event: ClaimedOutboxEvent): Promise<void> {
    validateEvent(event);
    const payload = {
      id: event.id,
      workspaceId: event.workspaceId,
      type: event.eventType,
      version: event.eventVersion,
      aggregate: { type: event.aggregateType, id: event.aggregateId },
      payload: JSON.parse(event.payloadJson) as Record<string, unknown>,
    };
    const response = await this.binding.fetch("https://bigfish-outbox.internal/v1/events", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.secret,
        "Content-Type": "application/json",
        "Idempotency-Key": event.id,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("OUTBOX_SINK_HTTP_" + response.status);
  }
}
