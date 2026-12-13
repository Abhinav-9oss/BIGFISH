import { runAgentWorker } from "./agent-worker.js";
import { handleOutboundWorkerRequest } from "./outbound-worker.js";
import { claimBrowserTask, completeBrowserTask, extendBrowserTaskLease, failBrowserTask } from "./browser-runtime.js";
import { BrowserRuntimeError, HttpBrowserRuntime } from "./browser-execution-client.js";
import { D1WorkspaceRepository } from "./d1-workspace-repository.js";
import { D1GlobalChatRepository } from "./global-chat-store.js";
import { D1UsageLedger } from "./usage-ledger.js";
import { D1MemoryRepository } from "./d1-memory-repository.js";
import { D1ScheduleRepository } from "./schedule-store.js";
import { D1AgentRepository } from "./agent-store.js";
import { D1ProjectRepository } from "./d1-project-repository.js";
import { getWorkspaceMetrics } from "./status-metrics.js";
import { D1IntelligenceRequestRepository } from "./intelligence-request-store.js";
import { D1IdempotencyStore, D1OutboxStore } from "./reliability-store.js";
import { drainOutbox, ServiceBindingOutboxSink } from "./outbox-delivery.js";
import { hashIdempotencyRequest, parseIdempotencyResponse } from "./idempotency-request.js";

interface Env {
  DB: D1Database;
  APP_ENV?: string;
  ALLOWED_ORIGINS?: string;
  AUTHCORE_ISSUER?: string;
  AUTHCORE_JWKS_URL?: string;
  LOCAL_RUNTIME_URL?: string;
  LOCAL_RUNTIME_TOKEN?: string;
  LOCAL_MODEL_ID?: string;
  BROWSER_RUNTIME_URL?: string;
  BROWSER_RUNTIME_TOKEN?: string;
  WORKER_AGENT_TOKEN?: string;
  WORKER_AGENT_WORKSPACE_ID?: string;
  LOCAL_RUNTIME_KIND?: string;
  LOCAL_RUNTIME_MAX_CONCURRENCY?: string;
  LOCAL_RUNTIME_MAX_DAILY_TASKS?: string;
  LOCAL_RUNTIME_MAX_INPUT_CHARS?: string;
  LOCAL_RUNTIME_MAX_OUTPUT_TOKENS?: string;
  COMMUNITY_COMPUTE_ENABLED?: string;
  COMPUTE_MAX_DAILY_TASKS?: string;
  OUTBOX_SINK?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  OUTBOX_DELIVERY_SECRET?: string;
}

interface AuthClaims {
  sub: string;
  email: string;
  name?: string;
  role?: string;
  iss?: string;
  exp: number;
  iat?: number;
  nbf?: number;
  emailVerified?: boolean;
  email_verified?: boolean;
  [key: string]: unknown;
}
type AuthJwk = JsonWebKey & { kid?: string; }
interface JwksDocument { keys?: AuthJwk[]; }

let jwksCache: { keys: AuthJwk[]; expiresAt: number } | null = null;

const allowedOrigins = (env: Env) =>
  (env.ALLOWED_ORIGINS ?? "http://localhost:5173").split(",").map((value) => value.trim()).filter(Boolean);

function isAllowedOrigin(origin: string, env: Env): boolean {
  if (allowedOrigins(env).includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "https:"
      && parsed.port === ""
      && !parsed.username
      && !parsed.password
      && parsed.hostname.endsWith(".bigfish-web.pages.dev")
      && parsed.hostname.length > "bigfish-web.pages.dev".length;
  } catch {
    return false;
  }
}

const responseHeaders = (origin?: string | null) => {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  });
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  return headers;
};

const json = (body: unknown, status = 200, origin?: string | null) =>
  new Response(JSON.stringify(body), { status, headers: responseHeaders(origin) });

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function decodeJwtPart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T;
}

async function loadJwks(env: Env, force = false): Promise<AuthJwk[]> {
  if (!env.AUTHCORE_JWKS_URL) throw new Error("AUTHCORE_JWKS_URL is not configured");
  if (!force && jwksCache && jwksCache.expiresAt > Date.now()) return jwksCache.keys;
  const response = await fetch(env.AUTHCORE_JWKS_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("AUTHCORE JWKS endpoint unavailable");
  const document = await response.json() as JwksDocument;
  if (!Array.isArray(document.keys) || document.keys.length === 0) throw new Error("AUTHCORE JWKS document has no keys");
  jwksCache = { keys: document.keys, expiresAt: Date.now() + 5 * 60 * 1000 };
  return jwksCache.keys;
}

async function verifyBearer(request: Request, env: Env, onFailure?: (reason: string) => void): Promise<AuthClaims | null> {
  const fail = (reason: string): null => { onFailure?.(reason); return null; };
  const authorization = request.headers.get("Authorization") ?? "";
  if (!authorization.toLowerCase().startsWith("bearer ")) return fail("missing_bearer");
  const token = authorization.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 3) return fail("malformed_jwt");
  if (!env.AUTHCORE_ISSUER || !env.AUTHCORE_JWKS_URL) return fail("auth_config_missing");

  try {
    const header = decodeJwtPart<{ alg?: string; kid?: string; typ?: string }>(parts[0]);
    const claims = decodeJwtPart<AuthClaims>(parts[1]);
    if (header.alg !== "EdDSA" || !header.kid || (header.typ !== undefined && header.typ !== "JWT" && header.typ !== "at+jwt")) return fail("unsupported_jwt_header");
    if (claims.iss !== env.AUTHCORE_ISSUER) return fail("issuer_mismatch");
    if (typeof claims.sub !== "string" || !claims.sub) return fail("subject_missing");
    if (typeof claims.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(claims.email)) return fail("email_missing_or_invalid");
    if (claims.role !== "authenticated") return fail("role_mismatch");
    if (claims.emailVerified === false || claims.email_verified === false) return fail("email_unverified");

    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(claims.exp) || claims.exp <= now || claims.exp > now + 60 * 60) return fail("token_expired_or_invalid_exp");
    if (typeof claims.nbf === "number" && claims.nbf > now + 60) return fail("token_not_yet_valid");
    if (typeof claims.iat === "number" && claims.iat > now + 60) return fail("token_issued_in_future");

    let keys = await loadJwks(env);
    let jwk = keys.find((key) => key.kid === header.kid && key.kty === "OKP" && key.crv === "Ed25519");
    if (!jwk) {
      keys = await loadJwks(env, true);
      jwk = keys.find((key) => key.kid === header.kid && key.kty === "OKP" && key.crv === "Ed25519");
    }
    if (!jwk) return fail("signing_key_not_found");

    const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      decodeBase64Url(parts[2]),
      new TextEncoder().encode(parts[0] + "." + parts[1]),
    );
    return valid ? claims : fail("signature_invalid");
  } catch {
    return fail("verifier_exception");
  }
}

async function ensureWorkspace(env: Env, claims: AuthClaims) {
  const displayName = typeof claims.name === "string" ? claims.name.slice(0, 100) : null;
  const result = await new D1WorkspaceRepository(env.DB).ensurePersonalWorkspace({
    userId: claims.sub,
    email: claims.email,
    displayName,
  });
  return {
    user: {
      id: result.user.id,
      email: result.user.email,
      display_name: result.user.displayName,
    },
    workspace: result.workspace,
  };
}

async function requireSession(request: Request, env: Env) {
  const claims = await verifyBearer(request, env);
  if (!claims) return null;
  const record = await new D1WorkspaceRepository(env.DB).findPersonalMembership(claims.sub);
  if (!record) return null;
  return {
    claims,
    membership: {
      workspace_id: record.workspaceId,
      role: record.role,
      id: record.userId,
      email: record.email,
      display_name: record.displayName,
    },
  };
}

type ChatMessageRow = { id: string; user_id: string; display_name: string; body: string; created_at: string };

async function fetchHandler(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const requestOrigin = request.headers.get("Origin");
  const corsOrigin = requestOrigin && isAllowedOrigin(requestOrigin, env) ? requestOrigin : null;

  if (requestOrigin && !corsOrigin) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...(corsOrigin ? { "Access-Control-Allow-Origin": corsOrigin, Vary: "Origin" } : {}),
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "600",
      },
    });
  }

  // Service-to-service worker routes use separate shared-token and workspace-scope authentication.
  const outboundWorkerResponse = await handleOutboundWorkerRequest(request, env);
  if (outboundWorkerResponse) return outboundWorkerResponse;

  if (request.method === "GET" && url.pathname === "/health") {
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return json({ ok: true, service: "bigfish-api", database: "connected", environment: env.APP_ENV ?? "production" }, 200, corsOrigin);
    } catch {
      return json({ ok: false, service: "bigfish-api", database: "unavailable" }, 503, corsOrigin);
    }
  }

  if (request.method === "GET" && url.pathname === "/health/auth") {
    try {
      const keys = await loadJwks(env);
      return json({ ok: true, service: "authcore-verifier", jwks: "available", keys: keys.length }, 200, corsOrigin);
    } catch {
      return json({ ok: false, service: "authcore-verifier", jwks: "unavailable" }, 503, corsOrigin);
    }
  }

  if (request.method === "GET" && url.pathname === "/v1/status") {
    // Public health checks may see service availability, never tenant-wide data.
    // Authenticated callers receive metrics scoped to their own workspace.
    let metrics: Awaited<ReturnType<typeof getWorkspaceMetrics>> | undefined;
    const authorization = request.headers.get("Authorization") ?? "";
    if (authorization.toLowerCase().startsWith("bearer ")) {
      let session;
      try { session = await requireSession(request, env); } catch {
        return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
      }
      if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
      try {
        metrics = await getWorkspaceMetrics(
          env.DB,
          session.membership.workspace_id,
          session.membership.id,
        );
      } catch {
        return json({ error: "STATUS_UNAVAILABLE" }, 503, corsOrigin);
      }
    }

    try {
      const tables = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      ).all<{ name: string }>();
      const tableCount = (tables.results ?? []).length;
      return json({
        platform: "BIGFISH",
        stage: "foundation",
        services: {
          api: "online", persistence: "online", authentication: "verified",
          intelligence: "ready", providers: "disabled", localModels: "awaiting_configuration",
          agents: "ready", memory: "online",
        },
        ...(metrics ? { metrics } : {}),
        database: { connected: true, tables: tableCount },
      }, 200, corsOrigin);
    } catch {
      return json({ error: "STATUS_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  if (request.method === "POST" && url.pathname === "/v1/session") {
    let authReason = "unknown";
    const claims = await verifyBearer(request, env, (reason) => { authReason = reason; });
    if (!claims) return json({ error: "UNAUTHORIZED", auth_reason: authReason }, 401, corsOrigin);
    try {
      const { user, workspace } = await ensureWorkspace(env, claims);
      return json({
        user: { id: user.id, email: user.email, displayName: user.display_name },
        workspace: { id: workspace.id, name: workspace.name },
      }, 200, corsOrigin);
    } catch {
      return json({ error: "SESSION_INITIALIZATION_FAILED" }, 503, corsOrigin);
    }
  }
  if (request.method === "GET" && url.pathname === "/v1/session") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    return json({
      user: { id: session.membership.id, email: session.membership.email, displayName: session.membership.display_name },
      workspace: { id: session.membership.workspace_id, role: session.membership.role },
    }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/agent-os/status" && request.method === "GET") {
    // Reject requests without a bearer token before touching auth services or D1.
    const authorization = request.headers.get("Authorization") ?? "";
    if (!authorization.toLowerCase().startsWith("bearer ")) {
      return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    }
    let session;
    try { session = await requireSession(request, env); } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    try {
      const workspaceId = session.membership.workspace_id;
      const [agentRows, taskRows, eventRows, scheduleRows, runtimeHeartbeat] = await Promise.all([
        env.DB.prepare(
          "SELECT id,name,description,role,status,created_at,json_extract(configuration_json, '$.managerAgentId') AS manager_agent_id,COALESCE(json_extract(configuration_json, '$.allowDelegation'),0) AS allow_delegation,COALESCE(json_extract(configuration_json, '$.allowScheduling'),0) AS allow_scheduling,COALESCE(json_extract(configuration_json, '$.maxConcurrency'),1) AS max_concurrency FROM agents WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50",
        ).bind(workspaceId).all<{
          id: string; name: string; description: string; role: string; status: string; created_at: string;
        }>(),
        env.DB.prepare(
          "SELECT status,COUNT(*) AS total FROM tasks WHERE workspace_id = ? GROUP BY status",
        ).bind(workspaceId).all<{ status: string; total: number }>(),
        env.DB.prepare(
          "SELECT e.id,e.event_type,e.created_at,t.title FROM task_events e JOIN tasks t ON t.id = e.task_id AND t.workspace_id = e.workspace_id WHERE e.workspace_id = ? ORDER BY e.created_at DESC LIMIT 12",
        ).bind(workspaceId).all<{
          id: string; event_type: string; created_at: string; title: string;
        }>(),
        env.DB.prepare(
          "SELECT id,agent_id,title,interval_minutes,next_run_at,last_run_at,status FROM agent_schedules WHERE workspace_id=? ORDER BY next_run_at ASC LIMIT 50",
        ).bind(workspaceId).all<{id:string;agent_id:string;title:string;interval_minutes:number;next_run_at:string;last_run_at:string|null;status:string}>(),
        env.DB.prepare(
          "SELECT status,model_id,model_ready,available_memory_mb,last_checked_at,last_error_code FROM agent_runtime_heartbeats WHERE id='primary' LIMIT 1",
        ).first<{status:string;model_id:string|null;model_ready:number;available_memory_mb:number|null;last_checked_at:string;last_error_code:string|null}>(),
      ]);
      const taskCounts: Record<string, number> = {
        queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0,
      };
      for (const row of taskRows.results ?? []) {
        if (Object.prototype.hasOwnProperty.call(taskCounts, row.status)) {
          taskCounts[row.status] = Number(row.total) || 0;
        }
      }
      const agents = agentRows.results ?? [];
      const runtimeConfigured = Boolean(
        env.LOCAL_RUNTIME_URL?.trim() && env.LOCAL_RUNTIME_TOKEN?.trim() && env.LOCAL_MODEL_ID?.trim(),
      );
      return json({
        agentOs: { name: "BIGFISH AGENT OS", version: 1 },
        workspace: { id: workspaceId, role: session.membership.role },
        agents: {
          total: agents.length,
          active: agents.filter((agent) => agent.status === "active").length,
          draft: agents.filter((agent) => agent.status === "draft").length,
          paused: agents.filter((agent) => agent.status === "paused").length,
          items: agents,
        },
        tasks: taskCounts,
        schedules: scheduleRows.results ?? [],
        recentEvents: eventRows.results ?? [],
        scheduler: {
          configured: true,
          intervalMinutes: 5,
          recurringSchedules: (scheduleRows.results ?? []).length,
          executionRequiresLocalRuntime: true,
        },
        runtime: {
          configured: runtimeConfigured,
          status: runtimeHeartbeat?.status ?? (runtimeConfigured ? "awaiting_first_health_check" : "awaiting_local_runtime"),
          ready: runtimeHeartbeat?.model_ready === 1,
          modelId: runtimeHeartbeat?.model_id ?? null,
          availableMemoryMb: runtimeHeartbeat?.available_memory_mb ?? null,
          lastCheckedAt: runtimeHeartbeat?.last_checked_at ?? null,
          lastErrorCode: runtimeHeartbeat?.last_error_code ?? null,
          providerPolicy: "local_only",
          paidFallbackEnabled: false,
        },
      }, 200, corsOrigin);
    } catch {
      return json({ error: "AGENT_OS_STATUS_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/projects" && request.method === "GET") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const projects = await new D1ProjectRepository(env.DB).listForWorkspace(session.membership.workspace_id);
    return json({ projects }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/projects" && request.method === "POST") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { name?: unknown; description?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    if (!name || name.length > 80 || description.length > 500) return json({ error: "INVALID_PROJECT" }, 400, corsOrigin);
    const id = crypto.randomUUID();
    try {
      const project = await new D1ProjectRepository(env.DB).createForWorkspace({
        id,
        workspaceId: session.membership.workspace_id,
        name,
        description,
        createdBy: session.membership.id,
      });
      return json({ project }, 201, corsOrigin);
    } catch {
      return json({ error: "PROJECT_CREATE_FAILED" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/agents" && request.method === "GET") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await new D1AgentRepository(env.DB).listForWorkspace(session.membership.workspace_id);
    return json({
      agents: rows.map((agent) => ({
        id: agent.id,
        name: agent.name,
        description: agent.description,
        role: agent.role,
        status: agent.status,
        created_at: agent.createdAt,
        manager_agent_id: agent.managerAgentId,
        allow_delegation: agent.allowDelegation ? 1 : 0,
        allow_scheduling: agent.allowScheduling ? 1 : 0,
        max_concurrency: agent.maxConcurrency,
      })),
    }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/agents" && request.method === "POST") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { name?: unknown; description?: unknown; role?: unknown; managerAgentId?: unknown; allowDelegation?: unknown; allowScheduling?: unknown; maxConcurrency?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const role = typeof body.role === "string" ? body.role.trim() : "general";
    if (!name || name.length > 60 || description.length > 500 || !/^[a-z0-9_-]{2,30}$/i.test(role)) return json({ error: "INVALID_AGENT" }, 400, corsOrigin);
    if (body.managerAgentId !== undefined && body.managerAgentId !== null && typeof body.managerAgentId !== "string") {
      return json({ error: "INVALID_AGENT_MANAGER" }, 400, corsOrigin);
    }
    const managerAgentId = typeof body.managerAgentId === "string" ? body.managerAgentId.trim() || null : null;
    const maxConcurrency = Number.isInteger(body.maxConcurrency) ? Math.min(5, Math.max(1, Number(body.maxConcurrency))) : 1;
    const id = crypto.randomUUID();
    try {
      const agent = await new D1AgentRepository(env.DB).createForWorkspace({
        id,
        workspaceId: session.membership.workspace_id,
        createdBy: session.membership.id,
        name,
        description,
        role,
        managerAgentId,
        allowDelegation: body.allowDelegation === true,
        allowScheduling: body.allowScheduling === true,
        maxConcurrency,
      });
      if (!agent) return json({ error: "AGENT_MANAGER_NOT_FOUND" }, 404, corsOrigin);
      return json({
        agent: {
          id: agent.id,
          name: agent.name,
          description: agent.description,
          role: agent.role,
          manager_agent_id: agent.managerAgentId,
          allow_delegation: agent.allowDelegation,
          allow_scheduling: agent.allowScheduling,
          max_concurrency: agent.maxConcurrency,
          status: agent.status,
        },
      }, 201, corsOrigin);
    } catch {
      return json({ error: "AGENT_CREATE_FAILED" }, 503, corsOrigin);
    }
  }

  const agentPolicyMatch = url.pathname.match(/^\/v1\/agents\/([^/]+)\/policy$/);
  if (request.method === "POST" && agentPolicyMatch) {
    let session;
    try { session = await requireSession(request, env); } catch { return json({error:"AUTH_VERIFICATION_UNAVAILABLE"},503,corsOrigin); }
    if (!session) return json({error:"UNAUTHORIZED"},401,corsOrigin);
    if (session.membership.role !== "owner" && session.membership.role !== "admin") return json({error:"FORBIDDEN"},403,corsOrigin);
    const agentId=decodeURIComponent(agentPolicyMatch[1]);
    let body:{allowDelegation?:unknown;allowScheduling?:unknown;maxConcurrency?:unknown};
    try { body=await request.json() as typeof body; } catch { return json({error:"INVALID_JSON"},400,corsOrigin); }
    if (typeof body.allowDelegation!=="boolean" || typeof body.allowScheduling!=="boolean" ||
        !Number.isInteger(body.maxConcurrency) || Number(body.maxConcurrency)<1 || Number(body.maxConcurrency)>5) {
      return json({error:"INVALID_AGENT_POLICY"},400,corsOrigin);
    }
    const policyResult = await new D1AgentRepository(env.DB).updatePolicy(
      session.membership.workspace_id,
      agentId,
      session.membership.id,
      {
        allowDelegation: body.allowDelegation,
        allowScheduling: body.allowScheduling,
        maxConcurrency: Number(body.maxConcurrency),
      },
    );
    if (policyResult === "not_found") return json({error:"AGENT_NOT_FOUND"},404,corsOrigin);
    if (policyResult === "invalid_configuration") return json({error:"AGENT_CONFIGURATION_INVALID"},409,corsOrigin);
    if (policyResult === "conflict") return json({error:"AGENT_POLICY_CONFLICT"},409,corsOrigin);
    return json({agentId,allow_delegation:body.allowDelegation,allow_scheduling:body.allowScheduling,max_concurrency:Number(body.maxConcurrency)},200,corsOrigin);
  }

  const agentActionMatch = url.pathname.match(/^\/v1\/agents\/([^/]+)\/(activate|pause)$/);
  if (request.method === "POST" && agentActionMatch) {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    if (session.membership.role !== "owner" && session.membership.role !== "admin") return json({ error: "FORBIDDEN" }, 403, corsOrigin);
    const agentId = decodeURIComponent(agentActionMatch[1]);
    const action = agentActionMatch[2];
    const status = action === "activate" ? "active" : "paused";
    const updated = await new D1AgentRepository(env.DB).setStatus(
      session.membership.workspace_id, agentId, session.membership.id, status,
    );
    if (!updated) return json({ error: "AGENT_NOT_FOUND" }, 404, corsOrigin);
    return json({ agentId, status }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/schedules" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await new D1ScheduleRepository(env.DB).listForWorkspace(session.membership.workspace_id);
    return json({
      schedules: rows.map((schedule) => ({
        id: schedule.id,
        agent_id: schedule.agentId,
        agent_name: schedule.agentName,
        title: schedule.title,
        interval_minutes: schedule.intervalMinutes,
        next_run_at: schedule.nextRunAt,
        last_run_at: schedule.lastRunAt,
        status: schedule.status,
        created_at: schedule.createdAt,
      })),
    }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/schedules" && request.method === "POST") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    if (session.membership.role !== "owner" && session.membership.role !== "admin") return json({ error: "FORBIDDEN" }, 403, corsOrigin);
    let body: {agentId?:unknown;title?:unknown;instructions?:unknown;intervalMinutes?:unknown};
    try { body = await request.json() as typeof body; } catch { return json({error:"INVALID_JSON"},400,corsOrigin); }
    const agentId = typeof body.agentId === "string" ? body.agentId : "";
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";
    const intervalMinutes = Number(body.intervalMinutes);
    if (!agentId || !title || title.length > 160 || instructions.length > 8000 ||
        !Number.isInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 10080) {
      return json({error:"INVALID_SCHEDULE"},400,corsOrigin);
    }
    const id=crypto.randomUUID();
    try {
      const result = await new D1ScheduleRepository(env.DB).createForWorkspace({
        id,
        workspaceId: session.membership.workspace_id,
        agentId,
        createdBy: session.membership.id,
        title,
        instructions,
        intervalMinutes,
      });
      if (result.status === "active_agent_not_found") return json({error:"ACTIVE_AGENT_NOT_FOUND"},404,corsOrigin);
      if (result.status === "scheduling_not_allowed") return json({error:"AGENT_SCHEDULING_NOT_ALLOWED"},403,corsOrigin);
      if (result.status === "agent_changed") return json({error:"AGENT_SCHEDULE_POLICY_CHANGED"},409,corsOrigin);
      return json({
        schedule: {
          id: result.schedule.id,
          agent_id: result.schedule.agentId,
          title: result.schedule.title,
          interval_minutes: result.schedule.intervalMinutes,
          status: result.schedule.status,
        },
        message: "The first run is scheduled after the selected interval.",
      },201,corsOrigin);
    } catch { return json({error:"SCHEDULE_CREATE_FAILED"},503,corsOrigin); }
  }

  const scheduleActionMatch=url.pathname.match(/^\/v1\/schedules\/([^/]+)\/(pause|resume)$/);
  if (request.method === "POST" && scheduleActionMatch) {
    let session;
    try { session=await requireSession(request,env); } catch { return json({error:"AUTH_VERIFICATION_UNAVAILABLE"},503,corsOrigin); }
    if (!session) return json({error:"UNAUTHORIZED"},401,corsOrigin);
    if (session.membership.role !== "owner" && session.membership.role !== "admin") return json({error:"FORBIDDEN"},403,corsOrigin);
    const scheduleId=decodeURIComponent(scheduleActionMatch[1]);
    const status=scheduleActionMatch[2]==="pause"?"paused":"active";
    const updated=await new D1ScheduleRepository(env.DB).setStatus(
      session.membership.workspace_id, scheduleId, status,
    );
    if (!updated) return json({error:"SCHEDULE_NOT_FOUND"},404,corsOrigin);
    return json({id:scheduleId,status},200,corsOrigin);
  }

  if (url.pathname === "/v1/tasks" && request.method === "GET") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await env.DB.prepare(
      "SELECT id,agent_id,title,status,priority,attempt_count,max_attempts,last_error,parent_task_id,delegated_by_agent_id,delegation_depth,schedule_id,created_at,updated_at FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(session.membership.workspace_id).all();
    return json({ tasks: rows.results ?? [] }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/tasks" && request.method === "POST") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { title?: unknown; input?: unknown; agentId?: unknown; priority?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title || title.length > 160) return json({ error: "INVALID_TASK" }, 400, corsOrigin);
    const input = body.input === undefined ? {} : body.input;
    const inputJson = JSON.stringify(input);
    if (inputJson.length > 12000) return json({ error: "TASK_INPUT_TOO_LARGE" }, 413, corsOrigin);
    const agentId = typeof body.agentId === "string" ? body.agentId : null;
    if (agentId) {
      const agent = await env.DB.prepare("SELECT id FROM agents WHERE id = ? AND workspace_id = ?")
        .bind(agentId, session.membership.workspace_id).first();
      if (!agent) return json({ error: "AGENT_NOT_FOUND" }, 404, corsOrigin);
    }
    const priority = Number.isInteger(body.priority) && Number(body.priority) >= 1 && Number(body.priority) <= 5 ? Number(body.priority) : 3;
    const id = crypto.randomUUID();
    try {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority) VALUES (?,?,?,?,?,?)")
          .bind(id, session.membership.workspace_id, agentId, title, inputJson, priority),
        env.DB.prepare("INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) VALUES (?,?,?,?,?,?)")
          .bind(crypto.randomUUID(), session.membership.workspace_id, id, session.membership.id, "task.created", JSON.stringify({ priority, agentId })),
      ]);
      return json({ task: { id, title, agentId, status: "queued", priority, attempt_count: 0, max_attempts: 3 } }, 202, corsOrigin);
    } catch {
      return json({ error: "TASK_CREATE_FAILED" }, 503, corsOrigin);
    }
  }

  if (request.method === "GET" && url.pathname === "/v1/usage") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const usage = await new D1UsageLedger(env.DB).getBudgetSnapshot(session.membership.workspace_id);
    return json({
      enabled: usage.enabled,
      dailyLimitUsd: usage.dailyLimitUsd,
      perRequestLimitUsd: usage.perRequestLimitUsd,
      spendTodayUsd: usage.spendTodayUsd,
      reservedTodayUsd: usage.reservedTodayUsd,
    }, 200, corsOrigin);
  }

    if (request.method === "GET" && url.pathname === "/v1/memories") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await new D1MemoryRepository(env.DB).listForUser(
      session.membership.workspace_id, session.membership.id,
    );
    return json({
      memories: rows.map((memory) => ({
        id: memory.id,
        memory_type: memory.memoryType,
        content: memory.content,
        metadata_json: memory.metadataJson,
        source: memory.source,
        training_consent: memory.trainingConsent ? 1 : 0,
        created_at: memory.createdAt,
        expires_at: memory.expiresAt,
      })),
    }, 200, corsOrigin);
  }

  if (request.method === "POST" && url.pathname === "/v1/memories") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { content?: unknown; memoryType?: unknown; metadata?: unknown; expiresAt?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const content = typeof body.content === "string" ? body.content.trim() : "";
    const memoryType = typeof body.memoryType === "string" ? body.memoryType.trim() : "note";
    const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? JSON.stringify(body.metadata) : "{}";
    const expiresAt = typeof body.expiresAt === "string" && Number.isFinite(Date.parse(body.expiresAt)) ? new Date(body.expiresAt).toISOString() : null;
    if (!content || content.length > 4000 || !/^[a-z0-9_-]{1,40}$/i.test(memoryType) || metadata.length > 2000) {
      return json({ error: "INVALID_MEMORY" }, 400, corsOrigin);
    }
    const id = crypto.randomUUID();
    try {
      const memory = await new D1MemoryRepository(env.DB).createForUser({
        id,
        workspaceId: session.membership.workspace_id,
        userId: session.membership.id,
        memoryType,
        content,
        metadataJson: metadata,
        expiresAt,
      });
      return json({
        memory: {
          id: memory.id,
          memoryType: memory.memoryType,
          content: memory.content,
          metadata: JSON.parse(memory.metadataJson) as Record<string, unknown>,
          source: memory.source,
          trainingConsent: memory.trainingConsent,
        },
      }, 201, corsOrigin);
    } catch {
      return json({ error: "MEMORY_CREATE_FAILED" }, 503, corsOrigin);
    }
  }

  if (request.method === "DELETE" && url.pathname.startsWith("/v1/memories/")) {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const id = decodeURIComponent(url.pathname.slice("/v1/memories/".length));
    if (!id || id.length > 80) return json({ error: "INVALID_MEMORY_ID" }, 400, corsOrigin);
    const deleted = await new D1MemoryRepository(env.DB).deleteForUser(
      session.membership.workspace_id, session.membership.id, id,
    );
    if (!deleted) return json({ error: "MEMORY_NOT_FOUND" }, 404, corsOrigin);
    return json({ deleted: true }, 200, corsOrigin);
  }

  const taskEventsMatch = url.pathname.match(/^\/v1\/tasks\/([^/]+)\/events$/);
  if (request.method === "GET" && taskEventsMatch) {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const taskId = decodeURIComponent(taskEventsMatch[1]);
    const task = await env.DB.prepare("SELECT id FROM tasks WHERE id = ? AND workspace_id = ?")
      .bind(taskId, session.membership.workspace_id).first();
    if (!task) return json({ error: "TASK_NOT_FOUND" }, 404, corsOrigin);
    const events = await env.DB.prepare("SELECT id,event_type,payload_json,created_at FROM task_events WHERE workspace_id = ? AND task_id = ? ORDER BY created_at ASC LIMIT 200")
      .bind(session.membership.workspace_id, taskId).all();
    return json({ events: events.results ?? [] }, 200, corsOrigin);
  }

  const taskActionMatch = url.pathname.match(/^\/v1\/tasks\/([^/]+)\/(cancel|retry)$/);
  if (request.method === "POST" && taskActionMatch) {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const taskId = decodeURIComponent(taskActionMatch[1]);
    const action = taskActionMatch[2];
    const isRetry = action === "retry";
    const update = await env.DB.prepare(
      isRetry
        ? "UPDATE tasks SET status = 'queued',attempt_count = 0,last_error = NULL,scheduled_at = NULL,worker_id = NULL,locked_until = NULL,updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'failed'"
        : "UPDATE tasks SET status = 'cancelled',updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND status = 'queued'",
    ).bind(taskId, session.membership.workspace_id).run();
    if (update.meta.changes !== 1) return json({ error: "TASK_STATE_CONFLICT" }, 409, corsOrigin);
    await env.DB.prepare("INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) VALUES (?,?,?,?,?,?)")
      .bind(crypto.randomUUID(), session.membership.workspace_id, taskId, session.membership.id, isRetry ? "task.retried" : "task.cancelled", "{}").run();
    return json({ taskId, status: isRetry ? "queued" : "cancelled" }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/global-chat" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const afterValue = url.searchParams.get("after");
    const after = afterValue ? afterValue : null;
    const afterId = url.searchParams.get("afterId") ?? "";
    const requestedLimit = Number(url.searchParams.get("limit"));
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(50, Math.max(1, Math.trunc(requestedLimit)))
      : 50;
    if ((after !== null && (!Number.isFinite(Date.parse(after)) || after.length > 40)) || afterId.length > 80) {
      return json({ error: "INVALID_CHAT_CURSOR" }, 400, corsOrigin);
    }
    try {
      const messages = await new D1GlobalChatRepository(env.DB).listMessages({ after, afterId, limit });
      return json({ messages: messages.map((message) => ({
        id: message.id,
        user_id: message.userId,
        display_name: message.displayName,
        body: message.body,
        created_at: message.createdAt,
      })) }, 200, corsOrigin);
    } catch {
      return json({ error: "GLOBAL_CHAT_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/global-chat" && request.method === "POST") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { body?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const messageBody = typeof body.body === "string" ? body.body.trim() : "";
    if (!messageBody || messageBody.length > 1000) return json({ error: "INVALID_CHAT_MESSAGE" }, 400, corsOrigin);
    try {
      const displayName = (session.membership.display_name || "BIGFISH member").trim().slice(0, 60) || "BIGFISH member";
      const result = await new D1GlobalChatRepository(env.DB).createMessage({
        id: crypto.randomUUID(),
        userId: session.membership.id,
        displayName,
        body: messageBody,
      });
      if (result.status === "rate_limited") return json({ error: "CHAT_RATE_LIMITED" }, 429, corsOrigin);
      if (result.status === "daily_limit") return json({ error: "CHAT_DAILY_LIMIT" }, 429, corsOrigin);
      const message = {
        id: result.message.id,
        user_id: result.message.userId,
        display_name: result.message.displayName,
        body: result.message.body,
        created_at: result.message.createdAt,
      };
      return json({ message }, 201, corsOrigin);
    } catch {
      return json({ error: "MESSAGE_SAVE_FAILED" }, 503, corsOrigin);
    }
  }

  const chatReportMatch = url.pathname.match(/^\/v1\/global-chat\/([^/]+)\/report$/);
  if (request.method === "POST" && chatReportMatch) {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let messageId: string;
    try { messageId = decodeURIComponent(chatReportMatch[1]); } catch { return json({ error: "INVALID_MESSAGE_ID" }, 400, corsOrigin); }
    let body: { reason?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const reason = ["spam", "harassment", "unsafe", "other"].includes(String(body.reason))
      ? String(body.reason) as "spam" | "harassment" | "unsafe" | "other"
      : "other";
    try {
      const result = await new D1GlobalChatRepository(env.DB).reportMessage(
        messageId, session.membership.id, reason,
      );
      if (result === "not_found") return json({ error: "MESSAGE_NOT_FOUND" }, 404, corsOrigin);
      if (result === "own_message") return json({ error: "CANNOT_REPORT_OWN_MESSAGE" }, 400, corsOrigin);
      if (result === "already_reported") return json({ error: "ALREADY_REPORTED" }, 409, corsOrigin);
      return json({ reported: true }, 201, corsOrigin);
    } catch {
      return json({ error: "REPORT_SUBMISSION_FAILED" }, 503, corsOrigin);
    }
  }

    if (url.pathname === "/v1/compute/nodes" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    try {
      const rows = await env.DB.prepare(
        "SELECT id,owner_id,node_type,status,capabilities_json,volunteer_consent,sandbox_verified,last_seen_at FROM compute_nodes WHERE workspace_id=? AND status!='revoked' ORDER BY last_seen_at DESC LIMIT 50",
      ).bind(session.membership.workspace_id).all<{
        id:string;owner_id:string;node_type:string;status:string;capabilities_json:string;
        volunteer_consent:number;sandbox_verified:number;last_seen_at:string;
      }>();
      const nodes = (rows.results ?? []).map((node) => {
        let capabilities: Record<string, unknown> = {};
        try { capabilities = JSON.parse(node.capabilities_json) as Record<string, unknown>; } catch { /* malformed metadata is not trusted */ }
        const fresh = Date.parse(node.last_seen_at) > Date.now() - 7 * 60 * 1000;
        return {
          id: node.id, ownerId: node.owner_id, type: node.node_type,
          state: node.status === "paused" ? "paused" : fresh && node.status === "online" ? "online" : "offline",
          capabilities, volunteerConsent: node.volunteer_consent === 1,
          sandboxVerified: node.sandbox_verified === 1, lastSeenAt: node.last_seen_at,
        };
      });
      return json({ nodes, communityComputeEnabled: env.COMMUNITY_COMPUTE_ENABLED === "true" }, 200, corsOrigin);
    } catch { return json({ error: "COMPUTE_NODE_LIST_UNAVAILABLE" }, 503, corsOrigin); }
  }

  if (url.pathname === "/v1/compute/nodes/register" && request.method === "POST") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    if (session.membership.role !== "owner" && session.membership.role !== "admin") return json({ error: "FORBIDDEN" }, 403, corsOrigin);
    let body: Record<string, unknown>;
    try { body = await request.json() as Record<string, unknown>; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const nodeId = typeof body.nodeId === "string" ? body.nodeId : "";
    const nodeType = body.nodeType;
    if (!/^[a-z0-9-]{12,80}$/i.test(nodeId) || !["browser","native","volunteer"].includes(String(nodeType))) {
      return json({ error: "INVALID_COMPUTE_NODE" }, 400, corsOrigin);
    }
    if (nodeType === "volunteer" && env.COMMUNITY_COMPUTE_ENABLED !== "true") {
      return json({ error: "COMMUNITY_COMPUTE_DISABLED" }, 403, corsOrigin);
    }
    if (nodeType === "volunteer" && body.volunteerConsent !== true) {
      return json({ error: "VOLUNTEER_CONSENT_REQUIRED" }, 400, corsOrigin);
    }
    const raw = body.capabilities && typeof body.capabilities === "object" && !Array.isArray(body.capabilities)
      ? body.capabilities as Record<string, unknown> : {};
    const allowedClasses = ["private_local","volunteer_safe","public_batch"];
    let taskClasses = Array.isArray(raw.taskClasses)
      ? raw.taskClasses.filter((value): value is string => typeof value === "string" && allowedClasses.includes(value)).slice(0,3)
      : [];
    if (nodeType === "volunteer") taskClasses = taskClasses.filter((value) => value !== "private_local");
    const modelIds = Array.isArray(raw.modelIds)
      ? raw.modelIds.filter((value): value is string => typeof value === "string" && /^[a-z0-9._:/-]{1,120}$/i.test(value)).slice(0,10)
      : [];
    const capabilities = {
      taskClasses, modelIds,
      webgpu: raw.webgpu === true, wasm: raw.wasm === true,
      memoryMb: Number.isFinite(raw.memoryMb) ? Math.max(0,Math.min(65536,Math.floor(Number(raw.memoryMb)))) : 0,
      concurrency: Number.isFinite(raw.concurrency) ? Math.max(1,Math.min(4,Math.floor(Number(raw.concurrency)))) : 1,
      ...(typeof raw.sandboxVersion === "string" ? { sandboxVersion: raw.sandboxVersion.slice(0,40) } : {}),
    };
    try {
      await env.DB.prepare(
        "INSERT INTO compute_nodes (id,workspace_id,owner_id,node_type,status,capabilities_json,volunteer_consent,sandbox_verified,last_seen_at) VALUES (?,?,?,?, 'online',?,?,0,strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT(id) DO UPDATE SET status='online',capabilities_json=excluded.capabilities_json,volunteer_consent=excluded.volunteer_consent,last_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE compute_nodes.workspace_id=excluded.workspace_id AND compute_nodes.owner_id=excluded.owner_id AND compute_nodes.status!='revoked'",
      ).bind(nodeId,session.membership.workspace_id,session.membership.id,nodeType,JSON.stringify(capabilities),nodeType === "volunteer" ? 1 : 0).run();
      const saved = await env.DB.prepare(
        "SELECT id,node_type,status FROM compute_nodes WHERE id=? AND workspace_id=? AND owner_id=? LIMIT 1",
      ).bind(nodeId,session.membership.workspace_id,session.membership.id).first<{id:string;node_type:string;status:string}>();
      if (!saved || saved.node_type !== nodeType) return json({ error: "COMPUTE_NODE_ID_CONFLICT" }, 409, corsOrigin);
      // A revoked identity is permanently blocked. Never translate revocation
      // into an ID-collision retry, which would let the same browser silently
      // enroll again under a freshly generated identifier.
      if (saved.status === "revoked") return json({ error: "COMPUTE_NODE_REVOKED" }, 403, corsOrigin);
      if (saved.status !== "online") return json({ error: "COMPUTE_NODE_NOT_ACTIVE" }, 409, corsOrigin);
      return json({ nodeId, state: "online", volunteerEnabled: nodeType === "volunteer" && env.COMMUNITY_COMPUTE_ENABLED === "true", sandboxVerified: false }, 201, corsOrigin);
    } catch { return json({ error: "COMPUTE_NODE_REGISTER_FAILED" }, 503, corsOrigin); }
  }

  const computeNodeAction = url.pathname.match(/^\/v1\/compute\/nodes\/([^/]+)\/(heartbeat|pause|revoke)$/);
  if (computeNodeAction && request.method === "POST") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const nodeId = decodeURIComponent(computeNodeAction[1]);
    const action = computeNodeAction[2];
    const nextState = action === "pause" ? "paused" : action === "revoke" ? "revoked" : "online";
    // A heartbeat is liveness-only. It must never undo an explicit pause;
    // a user must deliberately start/re-register the runtime to resume it.
    const result = action === "heartbeat"
      ? await env.DB.prepare(
          "UPDATE compute_nodes SET last_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND owner_id=? AND status='online'",
        ).bind(nodeId,session.membership.workspace_id,session.membership.id).run()
      : await env.DB.prepare(
          "UPDATE compute_nodes SET status=?,last_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND owner_id=? AND status!='revoked'",
        ).bind(nextState,nodeId,session.membership.workspace_id,session.membership.id).run();
    if (result.meta.changes !== 1) {
      return action === "heartbeat"
        ? json({ error: "COMPUTE_NODE_NOT_ACTIVE" }, 409, corsOrigin)
        : json({ error: "COMPUTE_NODE_NOT_FOUND" }, 404, corsOrigin);
    }
    return json({ nodeId, state: nextState }, 200, corsOrigin);
  }

  const browserRuntimeRoute = url.pathname.match(/^\/v1\/agent-os\/runtime\/(claim|heartbeat|complete|fail)$/);
  if (browserRuntimeRoute && request.method === "POST") {
    let session;
    try { session = await requireSession(request, env); } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    if (session.membership.role !== "owner" && session.membership.role !== "admin") {
      return json({ error: "FORBIDDEN" }, 403, corsOrigin);
    }
    const action = browserRuntimeRoute[1];
    let body: Record<string, unknown> = {};
    try {
      const parsed = await request.json() as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "INVALID_JSON" }, 400, corsOrigin);
      body = parsed as Record<string, unknown>;
    } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    if (action === "claim") {
      const nodeId = typeof body.nodeId === "string" ? body.nodeId : "";
      if (!/^[a-z0-9-]{12,80}$/i.test(nodeId)) return json({ error: "COMPUTE_NODE_REQUIRED" }, 400, corsOrigin);
      const configuredDailyLimit = Number(env.COMPUTE_MAX_DAILY_TASKS ?? "50");
      const dailyTaskLimit = Number.isFinite(configuredDailyLimit)
        ? Math.max(1, Math.min(500, Math.floor(configuredDailyLimit)))
        : 50;
      const usageDate = new Date().toISOString().slice(0, 10);
      let quotaReserved = false;
      try {
        const reservation = await env.DB.prepare(
          "INSERT INTO compute_usage_daily (workspace_id,usage_date,tasks_started) VALUES (?,?,1) " +
          "ON CONFLICT(workspace_id,usage_date) DO UPDATE SET tasks_started=tasks_started+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') " +
          "WHERE tasks_started < ?",
        ).bind(session.membership.workspace_id, usageDate, dailyTaskLimit).run();
        if (reservation.meta.changes !== 1) {
          return json({ error: "COMPUTE_DAILY_QUOTA_EXCEEDED", dailyLimit: dailyTaskLimit }, 429, corsOrigin);
        }
        quotaReserved = true;
        const claim = await claimBrowserTask(env.DB, session.membership.workspace_id, session.membership.id, nodeId);
        if (!claim) {
          await env.DB.prepare(
            "UPDATE compute_usage_daily SET tasks_started=MAX(0,tasks_started-1),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE workspace_id=? AND usage_date=?",
          ).bind(session.membership.workspace_id, usageDate).run();
          quotaReserved = false;
        }
        return json({ claim, dailyLimit: dailyTaskLimit }, 200, corsOrigin);
      } catch {
        if (quotaReserved) {
          await env.DB.prepare(
            "UPDATE compute_usage_daily SET tasks_started=MAX(0,tasks_started-1),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE workspace_id=? AND usage_date=?",
          ).bind(session.membership.workspace_id, usageDate).run().catch(() => undefined);
        }
        return json({ error: "TASK_CLAIM_FAILED" }, 503, corsOrigin);
      }
    }
    const taskId = typeof body.taskId === "string" ? body.taskId : "";
    const leaseToken = typeof body.leaseToken === "string" ? body.leaseToken : "";
    if (!taskId || taskId.length > 80 || !leaseToken || leaseToken.length > 200) {
      return json({ error: "INVALID_TASK_LEASE" }, 400, corsOrigin);
    }
    if (action === "heartbeat") {
      try {
        const extended = await extendBrowserTaskLease(env.DB, session.membership.workspace_id, taskId, leaseToken);
        return extended ? json({ renewed: true }, 200, corsOrigin) : json({ error: "TASK_LEASE_LOST" }, 409, corsOrigin);
      } catch { return json({ error: "TASK_LEASE_RENEWAL_FAILED" }, 503, corsOrigin); }
    }
    if (action === "fail") {
      const errorCode = typeof body.errorCode === "string" ? body.errorCode.slice(0, 80) : "BROWSER_EXECUTION_FAILED";
      try {
        const status = await failBrowserTask(env.DB, session.membership.workspace_id, taskId, leaseToken, errorCode);
        return json({ status }, status === "lease_lost" ? 409 : 200, corsOrigin);
      } catch { return json({ error: "TASK_FAILURE_UPDATE_FAILED" }, 503, corsOrigin); }
    }
    const content = typeof body.content === "string" ? body.content : "";
    const modelId = typeof body.modelId === "string" ? body.modelId.slice(0, 120) : "";
    const rawDelegations = Array.isArray(body.delegations) ? body.delegations : [];
    if (!content.trim() || content.length > 12000 || !modelId || rawDelegations.length > 3) {
      return json({ error: "INVALID_TASK_RESULT" }, 400, corsOrigin);
    }
    const delegations: Array<{agentId:string;title:string;instructions:string}> = [];
    for (const item of rawDelegations) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const value = item as Record<string, unknown>;
      if (typeof value.agentId === "string" && typeof value.title === "string" && typeof value.instructions === "string") {
        delegations.push({ agentId: value.agentId.slice(0, 80), title: value.title.slice(0, 160), instructions: value.instructions.slice(0, 8000) });
      }
    }
    try {
      const result = await completeBrowserTask(env.DB, session.membership.workspace_id, taskId, leaseToken, content, delegations, modelId);
      return result.completed
        ? json({ status: "succeeded", delegatedTaskIds: result.delegatedTaskIds }, 200, corsOrigin)
        : json({ error: "TASK_LEASE_LOST" }, 409, corsOrigin);
    } catch { return json({ error: "TASK_COMPLETION_FAILED" }, 503, corsOrigin); }
  }

  const intelligenceRequestMatch = url.pathname.match(/^\/v1\/intelligence\/requests\/([^/]+)$/);
  if (intelligenceRequestMatch && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const taskId = decodeURIComponent(intelligenceRequestMatch[1]);
    const task = await env.DB.prepare(
      "SELECT id,status,result_json,last_error,created_at,updated_at FROM tasks WHERE id=? AND workspace_id=? LIMIT 1",
    ).bind(taskId, session.membership.workspace_id).first<{id:string;status:string;result_json:string|null;last_error:string|null;created_at:string;updated_at:string}>();
    if (!task) return json({ error: "INTELLIGENCE_REQUEST_NOT_FOUND" }, 404, corsOrigin);
    let result: unknown = null;
    if (task.result_json) {
      try { result = JSON.parse(task.result_json) as unknown; } catch { result = null; }
    }
    return json({ requestId: task.id, status: task.status, result, errorCode: task.last_error, createdAt: task.created_at, updatedAt: task.updated_at }, 200, corsOrigin);
  }

  const intelligenceRequestMatch = url.pathname.match(/^\/v1\/intelligence\/requests\/([^/]+)$/);
  if (intelligenceRequestMatch && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let taskId: string;
    try { taskId = decodeURIComponent(intelligenceRequestMatch[1]); } catch {
      return json({ error: "INVALID_INTELLIGENCE_REQUEST_ID" }, 400, corsOrigin);
    }
    try {
      const task = await new D1IntelligenceRequestRepository(env.DB).getForWorkspace(
        session.membership.workspace_id, taskId,
      );
      if (!task) return json({ error: "INTELLIGENCE_REQUEST_NOT_FOUND" }, 404, corsOrigin);
      let result: unknown = null;
      if (task.resultJson) {
        try { result = JSON.parse(task.resultJson) as unknown; } catch { result = null; }
      }
      return json({
        requestId: task.id, status: task.status, result, errorCode: task.lastError,
        createdAt: task.createdAt, updatedAt: task.updatedAt,
      }, 200, corsOrigin);
    } catch {
      return json({ error: "INTELLIGENCE_REQUEST_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  if (request.method === "POST" && url.pathname === "/v1/intelligence/requests") {
    let session;
    try { session = await requireSession(request, env); } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { messages?: unknown; agentId?: unknown; taskType?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const agentId = typeof body.agentId === "string" ? body.agentId : "";
    if (!agentId || !Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 30) {
      return json({ error: "INVALID_INTELLIGENCE_REQUEST" }, 400, corsOrigin);
    }
    const messages: Array<{role:string;content:string}> = [];
    for (const item of body.messages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return json({ error: "INVALID_INTELLIGENCE_MESSAGE" }, 400, corsOrigin);
      const message = item as Record<string, unknown>;
      if (!["system","user","assistant"].includes(String(message.role)) || typeof message.content !== "string" || !message.content.trim() || message.content.length > 8000) {
        return json({ error: "INVALID_INTELLIGENCE_MESSAGE" }, 400, corsOrigin);
      }
      messages.push({ role: String(message.role), content: message.content });
    }
    const instructions = messages.map((message) => message.role.toUpperCase() + ": " + message.content).join("\n\n");
    if (instructions.length > 12000) return json({ error: "INTELLIGENCE_INPUT_TOO_LARGE" }, 413, corsOrigin);
    const id = crypto.randomUUID();
    const taskType = ["chat","analysis","coding","agent"].includes(String(body.taskType))
      ? String(body.taskType) as "chat" | "analysis" | "coding" | "agent"
      : "chat";
    const responseBody = { requestId: id, taskId: id, status: "queued", execution: "browser_local_runtime" };
    const idempotencyKey = request.headers.get("Idempotency-Key");
    const idempotencyStore = idempotencyKey ? new D1IdempotencyStore(env.DB) : null;
    let requestHash: string | null = null;
    let responseJson: string | null = null;
    if (idempotencyKey !== null) {
      if (!/^[\\x21-\\x7E]{1,255}$/.test(idempotencyKey)) {
        return json({ error: "INVALID_IDEMPOTENCY_KEY" }, 400, corsOrigin);
      }
      try {
        requestHash = await hashIdempotencyRequest({
          method: request.method,
          path: url.pathname,
          workspaceId: session.membership.workspace_id,
          userId: session.membership.id,
          body: { agentId, messages, taskType },
        });
        const started = await idempotencyStore!.begin({
          id: crypto.randomUUID(),
          workspaceId: session.membership.workspace_id,
          key: idempotencyKey,
          requestHash,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        });
        if (started.status === "replay") {
          const replay = parseIdempotencyResponse(started.responseJson);
          return replay
            ? json(replay.body, replay.status, corsOrigin)
            : json({ error: "IDEMPOTENCY_REPLAY_UNAVAILABLE" }, 503, corsOrigin);
        }
        if (started.status === "key_conflict") return json({ error: "IDEMPOTENCY_KEY_REUSED" }, 409, corsOrigin);
        if (started.status === "in_progress") return json({ error: "REQUEST_IN_PROGRESS" }, 409, corsOrigin);
        if (started.status === "failed") return json({ error: "PREVIOUS_REQUEST_FAILED_USE_NEW_KEY" }, 409, corsOrigin);
        responseJson = JSON.stringify({ status: 202, body: responseBody });
      } catch {
        return json({ error: "IDEMPOTENCY_UNAVAILABLE" }, 503, corsOrigin);
      }
    }

    try {
      const created = await new D1IntelligenceRequestRepository(env.DB).createForWorkspace({
        id,
        workspaceId: session.membership.workspace_id,
        agentId,
        actorId: session.membership.id,
        title: "Intelligence " + taskType + " request",
        instructions,
        taskType,
        ...(idempotencyKey && requestHash && responseJson ? {
          idempotency: { key: idempotencyKey, requestHash, responseJson },
        } : {}),
      });
      if (created.status === "agent_not_found") {
        if (idempotencyStore && requestHash && idempotencyKey) {
          await idempotencyStore.fail(session.membership.workspace_id, idempotencyKey, requestHash).catch(() => false);
        }
        return json({ error: "ACTIVE_AGENT_NOT_FOUND" }, 404, corsOrigin);
      }
      if (created.status === "idempotency_record_unavailable") {
        if (idempotencyStore && requestHash && idempotencyKey) {
          await idempotencyStore.fail(session.membership.workspace_id, idempotencyKey, requestHash).catch(() => false);
        }
        return json({ error: "IDEMPOTENCY_RECORD_EXPIRED" }, 409, corsOrigin);
      }
      return json(responseBody, 202, corsOrigin);
    } catch {
      if (idempotencyStore && requestHash && idempotencyKey) {
        await idempotencyStore.fail(session.membership.workspace_id, idempotencyKey, requestHash).catch(() => false);
      }
      return json({ error: "INTELLIGENCE_REQUEST_QUEUE_FAILED" }, 503, corsOrigin);
    }
  }

  const browserSessionMatch = url.pathname.match(/^\/v1\/browser\/sessions(?:\/([^/]+)\/(navigate|inspect|screenshot|close|follow-link|search))?$/);
  if (browserSessionMatch) {
    let session;
    try {
      session = await requireSession(request, env);
    } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    if (session.membership.role !== "owner" && session.membership.role !== "admin") {
      return json({ error: "FORBIDDEN" }, 403, corsOrigin);
    }
    if (!env.BROWSER_RUNTIME_URL?.trim() || !env.BROWSER_RUNTIME_TOKEN?.trim()) {
      return json({ error: "BROWSER_RUNTIME_NOT_CONFIGURED" }, 503, corsOrigin);
    }

    let runtime: HttpBrowserRuntime;
    try {
      runtime = new HttpBrowserRuntime(env.BROWSER_RUNTIME_URL, env.BROWSER_RUNTIME_TOKEN);
    } catch {
      return json({ error: "BROWSER_RUNTIME_CONFIGURATION_INVALID" }, 503, corsOrigin);
    }

    const publicSessionId = browserSessionMatch[1];
    const action = browserSessionMatch[2];
    if (!publicSessionId) {
      if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405, corsOrigin);
      try {
        await env.DB.prepare(
          "DELETE FROM browser_sessions WHERE expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now') OR hard_expires_at<=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        ).run();
        const id = crypto.randomUUID();
        const createdAt = Date.now();
        const provisionalExpiresAt = new Date(createdAt + 10 * 60 * 1000).toISOString();
        const provisionalHardExpiresAt = new Date(createdAt + 15 * 60 * 1000).toISOString();
        const reservation = await env.DB.prepare(
          "INSERT INTO browser_sessions (id,workspace_id,user_id,runtime_session_id,expires_at,hard_expires_at) SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM browser_sessions WHERE workspace_id=? AND user_id=? AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND hard_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')) < 2",
        ).bind(
          id,
          session.membership.workspace_id,
          session.membership.id,
          "pending:" + id,
          provisionalExpiresAt,
          provisionalHardExpiresAt,
          session.membership.workspace_id,
          session.membership.id,
        ).run();
        if (Number(reservation.meta?.changes ?? 0) !== 1) {
          return json({ error: "BROWSER_SESSION_LIMIT_REACHED" }, 429, corsOrigin);
        }

        let remote: Awaited<ReturnType<HttpBrowserRuntime["createSession"]>> | undefined;
        try {
          remote = await runtime.createSession();
          const hardExpiresAt = new Date(createdAt + remote.maxLifetimeMs).toISOString();
          const expiresAt = new Date(Math.min(createdAt + remote.expiresInMs, createdAt + remote.maxLifetimeMs)).toISOString();
          const persisted = await env.DB.prepare(
            "UPDATE browser_sessions SET runtime_session_id=?,expires_at=?,hard_expires_at=? WHERE id=? AND workspace_id=? AND user_id=?",
          ).bind(
            remote.sessionId,
            expiresAt,
            hardExpiresAt,
            id,
            session.membership.workspace_id,
            session.membership.id,
          ).run();
          if (Number(persisted.meta?.changes ?? 0) !== 1) {
            await runtime.closeSession(remote.sessionId).catch(() => {});
            await env.DB.prepare(
              "DELETE FROM browser_sessions WHERE id=? AND workspace_id=? AND user_id=?",
            ).bind(id, session.membership.workspace_id, session.membership.id).run();
            return json({ error: "BROWSER_SESSION_PERSISTENCE_FAILED" }, 503, corsOrigin);
          }
          return json({ session: { id, expiresAt } }, 201, corsOrigin);
        } catch (error) {
          if (remote) await runtime.closeSession(remote.sessionId).catch(() => {});
          await env.DB.prepare(
            "DELETE FROM browser_sessions WHERE id=? AND workspace_id=? AND user_id=?",
          ).bind(id, session.membership.workspace_id, session.membership.id).run();
          if (error instanceof BrowserRuntimeError) return json({ error: error.message }, error.status, corsOrigin);
          return json({ error: "BROWSER_RUNTIME_UNAVAILABLE" }, 503, corsOrigin);
        }
      } catch {
        return json({ error: "BROWSER_SESSION_PERSISTENCE_FAILED" }, 503, corsOrigin);
      }
    }

    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405, corsOrigin);
    const owned = await env.DB.prepare(
      "SELECT id,runtime_session_id,expires_at,hard_expires_at FROM browser_sessions WHERE id=? AND workspace_id=? AND user_id=? LIMIT 1",
    ).bind(publicSessionId, session.membership.workspace_id, session.membership.id).first<{
      id: string;
      runtime_session_id: string;
      expires_at: string;
      hard_expires_at: string;
    }>();
    if (!owned) return json({ error: "BROWSER_SESSION_NOT_FOUND" }, 404, corsOrigin);
    if (owned.expires_at <= new Date().toISOString() || owned.hard_expires_at <= new Date().toISOString()) {
      await env.DB.prepare(
        "DELETE FROM browser_sessions WHERE id=? AND workspace_id=? AND user_id=?",
      ).bind(publicSessionId, session.membership.workspace_id, session.membership.id).run();
      return json({ error: "BROWSER_SESSION_EXPIRED" }, 410, corsOrigin);
    }

    if (action === "close") {
      try {
        await runtime.closeSession(owned.runtime_session_id);
      } catch {
        // Runtime TTL remains the cleanup fallback.
      }
      await env.DB.prepare(
        "DELETE FROM browser_sessions WHERE id=? AND workspace_id=? AND user_id=?",
      ).bind(publicSessionId, session.membership.workspace_id, session.membership.id).run();
      return json({ closed: true }, 200, corsOrigin);
    }

    const idleExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    await env.DB.prepare(
      "UPDATE browser_sessions SET last_used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),expires_at=MIN(?,hard_expires_at) WHERE id=? AND workspace_id=? AND user_id=?",
    ).bind(idleExpiresAt, publicSessionId, session.membership.workspace_id, session.membership.id).run();

    const readActionBody = async (): Promise<Record<string, unknown>> => {
      const contentLength = Number(request.headers.get("content-length") || 0);
      if (contentLength > 4096) throw new BrowserRuntimeError("REQUEST_BODY_TOO_LARGE", 413);
      const rawBody = await request.text();
      if (rawBody.length > 4096) throw new BrowserRuntimeError("REQUEST_BODY_TOO_LARGE", 413);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new BrowserRuntimeError("INVALID_JSON", 400);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new BrowserRuntimeError("INVALID_JSON", 400);
      }
      return parsed as Record<string, unknown>;
    };

    try {
      if (action === "navigate") {
        const body = await readActionBody();
        const target = typeof body.url === "string" ? body.url.trim() : "";
        if (!target || target.length > 2048) return json({ error: "INVALID_BROWSER_URL" }, 400, corsOrigin);
        return json(await runtime.navigate(owned.runtime_session_id, target), 200, corsOrigin);
      }
      if (action === "inspect") {
        return json(await runtime.inspect(owned.runtime_session_id), 200, corsOrigin);
      }
      if (action === "follow-link") {
        const body = await readActionBody();
        const index = body.index;
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= 25) {
          return json({ error: "INVALID_BROWSER_LINK_INDEX" }, 400, corsOrigin);
        }
        return json(await runtime.followLink(owned.runtime_session_id, index), 200, corsOrigin);
      }
      if (action === "search") {
        const body = await readActionBody();
        const query = typeof body.query === "string" ? body.query.trim() : "";
        if (!query || query.length > 300) return json({ error: "INVALID_SEARCH_QUERY" }, 400, corsOrigin);
        return json(await runtime.search(owned.runtime_session_id, query), 200, corsOrigin);
      }
      if (action === "screenshot") {
        const image = await runtime.screenshot(owned.runtime_session_id);
        const headers = responseHeaders(corsOrigin);
        headers.set("Content-Type", "image/png");
        headers.set("Content-Length", String(image.byteLength));
        return new Response(image, { status: 200, headers });
      }
      return json({ error: "BROWSER_ACTION_NOT_FOUND" }, 404, corsOrigin);
    } catch (error) {
      if (error instanceof BrowserRuntimeError) return json({ error: error.message }, error.status, corsOrigin);
      return json({ error: "BROWSER_RUNTIME_REQUEST_FAILED" }, 503, corsOrigin);
    }
  }

  return json({ error: "NOT_FOUND" }, 404, corsOrigin);
}

export default {
  fetch: fetchHandler,
  async scheduled(controller: ScheduledController, env: Env) {
    try {
      const result = await runAgentWorker(env);
      console.log(JSON.stringify({
        event: "agent_worker.tick",
        cron: controller.cron,
        status: result.status,
        processed: result.processed ?? 0,
      }));
    } catch (error) {
      console.error(JSON.stringify({
        event: "agent_worker.error",
        name: error instanceof Error ? error.name : "UnknownError",
      }));
    }

    if (!env.OUTBOX_SINK || !env.OUTBOX_DELIVERY_SECRET) return;
    try {
      const sink = new ServiceBindingOutboxSink(env.OUTBOX_SINK, env.OUTBOX_DELIVERY_SECRET);
      const result = await drainOutbox(
        new D1OutboxStore(env.DB), sink, "outbox-" + crypto.randomUUID(), 20,
      );
      console.log(JSON.stringify({ event: "outbox_worker.tick", cron: controller.cron, ...result }));
    } catch (error) {
      console.error(JSON.stringify({
        event: "outbox_worker.error",
        name: error instanceof Error ? error.name : "UnknownError",
      }));
    }
  },
};
