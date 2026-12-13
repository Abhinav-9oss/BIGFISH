export interface IdempotencyRequestInput {
  method: string;
  path: string;
  workspaceId: string;
  userId: string;
  body: unknown;
}

/** Canonical JSON prevents property insertion order from changing request identity. */
export function canonicalJson(value: unknown): string {
  let nodes = 0;
  const normalize = (item: unknown, depth: number): unknown => {
    nodes += 1;
    if (nodes > 5000 || depth > 20) throw new Error("IDEMPOTENCY_BODY_TOO_COMPLEX");
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new Error("IDEMPOTENCY_BODY_INVALID");
      return item;
    }
    if (Array.isArray(item)) return item.map((entry) => normalize(entry, depth + 1));
    if (typeof item === "object") {
      const record = item as Record<string, unknown>;
      const result = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(record).sort()) {
        result[key] = normalize(record[key], depth + 1);
      }
      return result;
    }
    throw new Error("IDEMPOTENCY_BODY_INVALID");
  };
  return JSON.stringify(normalize(value, 0));
}

/** Binds a key to the authenticated tenant, actor, route and canonical payload. */
export async function hashIdempotencyRequest(input: IdempotencyRequestInput): Promise<string> {
  if (!input.method || !input.path || !input.workspaceId || !input.userId) {
    throw new Error("IDEMPOTENCY_CONTEXT_INVALID");
  }
  const canonical = canonicalJson({
    method: input.method.toUpperCase(),
    path: input.path,
    workspaceId: input.workspaceId,
    userId: input.userId,
    body: input.body,
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export interface IdempotencyResponse {
  status: number;
  body: Record<string, unknown>;
}

/** Reject malformed or non-success envelopes rather than replaying ambiguous data. */
export function parseIdempotencyResponse(value: string): IdempotencyResponse | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const envelope = parsed as Record<string, unknown>;
    if (!Number.isInteger(envelope.status) || Number(envelope.status) < 200 || Number(envelope.status) > 299) return null;
    if (!envelope.body || typeof envelope.body !== "object" || Array.isArray(envelope.body)) return null;
    return { status: Number(envelope.status), body: envelope.body as Record<string, unknown> };
  } catch {
    return null;
  }
}
