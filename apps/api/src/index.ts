import { runAgentWorker } from "./agent-worker.js";
import { claimBrowserTask, completeBrowserTask, extendBrowserTaskLease, failBrowserTask } from "./browser-runtime.js";
import { BrowserRuntimeError, HttpBrowserRuntime } from "./browser-execution-client.js";
import { D1WorkspaceRepository } from "./d1-workspace-repository.js";
import { D1MemoryRepository } from "./d1-memory-repository.js";
import { D1ProjectRepository } from "./d1-project-repository.js";
import { D1TaskStore } from "./task-store.js";
import { D1UsageLedger } from "./usage-ledger.js";
import { D1AgentRepository } from "./agent-store.js";
import { D1ScheduleRepository } from "./schedule-store.js";
import { D1BrowserSessionRepository } from "./browser-session-store.js";
import { D1IdempotencyStore } from "./reliability-store.js";
import { D1OutboxStore } from "./reliability-store.js";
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
  const allowed = allowedOrigins(env);
  const corsOrigin = requestOrigin && allowed.includes(requestOrigin) ? requestOrigin : null;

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
    try {
      const tables = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      ).all<{ name: string }>();
      const tableNames = new Set((tables.results ?? []).map((row) => row.name));
      const count = async (table: string): Promise<number> => {
        if (!tableNames.has(table)) return 0;
        const row = await env.DB.prepare("SELECT COUNT(*) AS total FROM " + table).first<{ total: number }>();
        return Number(row?.total ?? 0);
      };
      const [workspaces, projects, agents, tasks, memories] = await Promise.all([
        count("workspaces"), count("projects"), count("agents"), count("tasks"), count("memories"),
      ]);
      return json({
        platform: "BIGFISH",
        stage: "foundation",
        services: {
          api: "online", persistence: "online", authentication: "verified",
          intelligence: "ready", providers: "disabled", localModels: "awaiting_configuration",
          agents: "ready", memory: "online",
        },
        metrics: { workspaces, projects, agents, tasks, memories },
        database: { connected: true, tables: tableNames.size },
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
    const rows = await new D1ProjectRepository(env.DB).listForWorkspace(session.membership.workspace_id);
    return json({
      projects: rows.map((project) => ({
        id: project.id,
        name: project.name,
        description: project.description,
        status: project.status,
        created_at: project.createdAt,
        updated_at: project.updatedAt,
      })),
    }, 200, corsOrigin);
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
    const rows = await new D1TaskStore(env.DB).listForWorkspace(session.membership.workspace_id);
    return json({
      tasks: rows.map((task) => ({
        id: task.id,
        agent_id: task.agentId,
        title: task.title,
        status: task.status,
        priority: task.priority,
        attempt_count: task.attemptCount,
        max_attempts: task.maxAttempts,
        last_error: task.lastError,
        parent_task_id: task.parentTaskId,
        delegated_by_agent_id: task.delegatedByAgentId,
        delegation_depth: task.delegationDepth,
        schedule_id: task.scheduleId,
        created_at: task.createdAt,
        updated_at: task.updatedAt,
      })),
    }, 200, corsOrigin);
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
    const agentId = typeof body.agentId === "string" ? body.agentId.trim() || null : null;
    const priority = Number.isInteger(body.priority) && Number(body.priority) >= 1 && Number(body.priority) <= 5 ? Number(body.priority) : 3;
    const id = crypto.randomUUID();
    try {
      const task = await new D1TaskStore(env.DB).createForWorkspace({
        id,
        workspaceId: session.membership.workspace_id,
        agentId,
        title,
        inputJson,
        priority,
        actorId: session.membership.id,
      });
      if (!task) return json({ error: "AGENT_NOT_FOUND" }, 404, corsOrigin);
      return json({
        task: {
          id: task.id,
          title: task.title,
          agentId: task.agentId,
          status: task.status,
          priority: task.priority,
          attempt_count: task.attemptCount,
          max_attempts: task.maxAttempts,
        },
      }, 202, corsOrigin);
    } catch {
      return json({ error: "TASK_CREATE_FAILED" }, 503, corsOrigin);
    }
  }

  if (request.method === "GET" && url.pathname === "/v1/usage") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const snapshot = await new D1UsageLedger(env.DB).getBudgetSnapshot(session.membership.workspace_id);
    return json(snapshot, 200, corsOrigin);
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
          metadata: memory.metadataJson,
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
    const events = await new D1TaskStore(env.DB).listEventsForTask(
      session.membership.workspace_id, taskId,
    );
    if (!events) return json({ error: "TASK_NOT_FOUND" }, 404, corsOrigin);
    return json({
      events: events.map((event) => ({
        id: event.id,
        event_type: event.eventType,
        payload_json: event.payloadJson,
        created_at: event.createdAt,
      })),
    }, 200, corsOrigin);
  }

  const taskActionMatch = url.pathname.match(/^\/v1\/tasks\/([^/]+)\/(cancel|retry)$/);
  if (request.method === "POST" && taskActionMatch) {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const taskId = decodeURIComponent(taskActionMatch[1]);
    const action = taskActionMatch[2];
    const isRetry = action === "retry";
    const store = new D1TaskStore(env.DB);
    const changed = isRetry
      ? await store.retry(session.membership.workspace_id, taskId, session.membership.id)
      : await store.cancel(session.membership.workspace_id, taskId, session.membership.id);
    if (!changed) return json({ error: "TASK_STATE_CONFLICT" }, 409, corsOrigin);
    return json({ taskId, status: isRetry ? "queued" : "cancelled" }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/global-chat" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const after = url.searchParams.get("after");
    const afterId = url.searchParams.get("afterId") ?? "";
    const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    try {
      const rows = after
        ? await env.DB.prepare("SELECT id,user_id,display_name,body,created_at FROM global_chat_messages WHERE created_at > ? OR (created_at = ? AND id > ?) ORDER BY created_at ASC,id ASC LIMIT ?")
          .bind(after, after, afterId, limit).all<ChatMessageRow>()
        : await env.DB.prepare("SELECT id,user_id,display_name,body,created_at FROM global_chat_messages ORDER BY created_at DESC,id DESC LIMIT ?")
          .bind(limit).all<ChatMessageRow>();
      const messages = after ? (rows.results ?? []) : (rows.results ?? []).reverse();
      return json({ messages }, 200, corsOrigin);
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
      const recent = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM global_chat_messages WHERE user_id = ? AND datetime(created_at) >= datetime('now','-1 minute')"
      ).bind(session.membership.id).first<{ total: number }>();
      if (Number(recent?.total ?? 0) >= 8) return json({ error: "CHAT_RATE_LIMITED" }, 429, corsOrigin);
      const daily = await env.DB.prepare(
        "SELECT COUNT(*) AS total FROM global_chat_messages WHERE user_id = ? AND date(created_at) = date('now')"
      ).bind(session.membership.id).first<{ total: number }>();
      if (Number(daily?.total ?? 0) >= 100) return json({ error: "CHAT_DAILY_LIMIT" }, 429, corsOrigin);
      const id = crypto.randomUUID();
      const displayName = (session.membership.display_name || "BIGFISH member").trim().slice(0, 60) || "BIGFISH member";
      await env.DB.prepare("INSERT INTO global_chat_messages (id,user_id,display_name,body) VALUES (?,?,?,?)")
        .bind(id, session.membership.id, displayName, messageBody).run();
      const message = await env.DB.prepare("SELECT id,user_id,display_name,body,created_at FROM global_chat_messages WHERE id = ?")
        .bind(id).first<ChatMessageRow>();
      if (!message) return json({ error: "MESSAGE_SAVE_FAILED" }, 503, corsOrigin);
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
    const messageId = decodeURIComponent(chatReportMatch[1]);
    let body: { reason?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const reason = ["spam","harassment","unsafe","other"].includes(String(body.reason)) ? String(body.reason) : "other";
    try {
      const message = await env.DB.prepare("SELECT id,user_id FROM global_chat_messages WHERE id = ?").bind(messageId).first<{id:string;user_id:string}>();
      if (!message) return json({ error: "MESSAGE_NOT_FOUND" }, 404, corsOrigin);
      if (message.user_id === session.membership.id) return json({ error: "CANNOT_REPORT_OWN_MESSAGE" }, 400, corsOrigin);
      await env.DB.prepare("INSERT INTO global_chat_reports (id,message_id,reporter_id,reason) VALUES (?,?,?,?)")
        .bind(crypto.randomUUID(), messageId, session.membership.id, reason).run();
      return json({ reported: true }, 201, corsOrigin);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      if (detail.includes("UNIQUE")) return json({ error: "ALREADY_REPORTED" }, 409, corsOrigin);
      return json({ error: "REPORT_SUBMISSION_FAILED" }, 503, corsOrigin);
    }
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
    if (action !== "claim") {
      try {
        const parsed = await request.json() as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "INVALID_JSON" }, 400, corsOrigin);
        body = parsed as Record<string, unknown>;
      } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    }
    if (action === "claim") {
      try {
        const claim = await claimBrowserTask(env.DB, session.membership.workspace_id, session.membership.id);
        return json({ claim }, 200, corsOrigin);
      } catch { return json({ error: "TASK_CLAIM_FAILED" }, 503, corsOrigin); }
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
    const taskType = ["chat","analysis","coding","agent"].includes(String(body.taskType)) ? String(body.taskType) : "chat";
    const responseBody = { requestId: id, taskId: id, status: "queued", execution: "browser_local_runtime" };
    const idempotencyKey = request.headers.get("Idempotency-Key");
    const idempotencyStore = idempotencyKey ? new D1IdempotencyStore(env.DB) : null;
    let requestHash: string | null = null;
    let responseJson: string | null = null;
    if (idempotencyKey !== null) {
      if (!/^[\x21-\x7E]{1,255}$/.test(idempotencyKey)) {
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
      const agent = await env.DB.prepare("SELECT id FROM agents WHERE id=? AND workspace_id=? AND status='active' LIMIT 1")
        .bind(agentId, session.membership.workspace_id).first<{id:string}>();
      if (!agent) {
        if (idempotencyStore && requestHash && idempotencyKey) {
          await idempotencyStore.fail(session.membership.workspace_id, idempotencyKey, requestHash).catch(() => false);
        }
        return json({ error: "ACTIVE_AGENT_NOT_FOUND" }, 404, corsOrigin);
      }
    } catch {
      if (idempotencyStore && requestHash && idempotencyKey) {
        await idempotencyStore.fail(session.membership.workspace_id, idempotencyKey, requestHash).catch(() => false);
      }
      return json({ error: "AGENT_LOOKUP_FAILED" }, 503, corsOrigin);
    }
    try {
      const eventId = crypto.randomUUID();
      const taskEventId = crypto.randomUUID();
      const eventPayload = JSON.stringify({ taskId: id, agentId, taskType });
      const taskInsert = env.DB.prepare(
        "INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority) " +
        "SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM agents WHERE id=? AND workspace_id=? AND status='active')",
      ).bind(id, session.membership.workspace_id, agentId, "Intelligence " + taskType + " request",
        JSON.stringify({ instructions, taskType }), 3, agentId, session.membership.workspace_id);
      const eventInsert = env.DB.prepare(
        "INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) " +
        "SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=?)",
      ).bind(taskEventId, session.membership.workspace_id, id, session.membership.id,
        "intelligence.request_queued", JSON.stringify({ agentId, taskType }), id, session.membership.workspace_id);
      const outboxInsert = env.DB.prepare(
        "INSERT INTO outbox_events (id,workspace_id,event_type,event_version,aggregate_type,aggregate_id,payload_json) " +
        "SELECT ?,?, 'intelligence.request_queued',1,'task',?,? WHERE EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=?)",
      ).bind(eventId, session.membership.workspace_id, id, eventPayload, id, session.membership.workspace_id);
      if (idempotencyKey && requestHash && responseJson) {
        // Create the task, audit event and outbox event before completing the key.
        // Every dependent write is conditional on the preceding task insert in this D1 transaction.
        const results = await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority) " +
            "SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM idempotency_records WHERE workspace_id=? AND idempotency_key=? AND request_hash=? AND status='pending' AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
            "AND EXISTS (SELECT 1 FROM agents WHERE id=? AND workspace_id=? AND status='active')",
          ).bind(id, session.membership.workspace_id, agentId, "Intelligence " + taskType + " request",
            JSON.stringify({ instructions, taskType }), 3, session.membership.workspace_id, idempotencyKey,
            requestHash, agentId, session.membership.workspace_id),
          eventInsert,
          outboxInsert,
          env.DB.prepare(
            "UPDATE idempotency_records SET status='completed',response_json=? WHERE workspace_id=? AND idempotency_key=? AND request_hash=? AND status='pending' " +
            "AND EXISTS (SELECT 1 FROM tasks WHERE id=? AND workspace_id=?) " +
            "AND EXISTS (SELECT 1 FROM task_events WHERE id=? AND workspace_id=? AND task_id=?) " +
            "AND EXISTS (SELECT 1 FROM outbox_events WHERE id=? AND workspace_id=? AND aggregate_id=?)",
          ).bind(responseJson, session.membership.workspace_id, idempotencyKey, requestHash,
            id, session.membership.workspace_id, taskEventId, session.membership.workspace_id, id,
            eventId, session.membership.workspace_id, id),
        ]);
        if (Number(results[0]?.meta.changes ?? 0) !== 1) {
          await idempotencyStore!.fail(session.membership.workspace_id, idempotencyKey, requestHash).catch(() => false);
          const stillActive = await env.DB.prepare(
            "SELECT id FROM agents WHERE id=? AND workspace_id=? AND status='active' LIMIT 1",
          ).bind(agentId, session.membership.workspace_id).first<{id:string}>();
          return stillActive
            ? json({ error: "IDEMPOTENCY_RECORD_EXPIRED" }, 409, corsOrigin)
            : json({ error: "ACTIVE_AGENT_NOT_FOUND" }, 404, corsOrigin);
        }
        if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
          throw new Error("OUTBOX_TRANSACTION_INCOMPLETE");
        }
      } else {
        const results = await env.DB.batch([taskInsert, eventInsert, outboxInsert]);
        if (Number(results[0]?.meta.changes ?? 0) !== 1) {
          return json({ error: "ACTIVE_AGENT_NOT_FOUND" }, 404, corsOrigin);
        }
        if (results.some((result) => Number(result.meta.changes ?? 0) !== 1)) {
          throw new Error("OUTBOX_TRANSACTION_INCOMPLETE");
        }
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
        const repository = new D1BrowserSessionRepository(env.DB);
        await repository.pruneExpired();
        const id = crypto.randomUUID();
        const createdAt = Date.now();
        const provisionalExpiresAt = new Date(createdAt + 10 * 60 * 1000).toISOString();
        const provisionalHardExpiresAt = new Date(createdAt + 15 * 60 * 1000).toISOString();
        const reserved = await repository.reserveForUser({
          id,
          workspaceId: session.membership.workspace_id,
          userId: session.membership.id,
          provisionalRuntimeSessionId: "pending:" + id,
          expiresAt: provisionalExpiresAt,
          hardExpiresAt: provisionalHardExpiresAt,
          maxActiveSessions: 2,
        });
        if (!reserved) return json({ error: "BROWSER_SESSION_LIMIT_REACHED" }, 429, corsOrigin);

        let remote: Awaited<ReturnType<HttpBrowserRuntime["createSession"]>> | undefined;
        try {
          remote = await runtime.createSession();
          const hardExpiresAt = new Date(createdAt + remote.maxLifetimeMs).toISOString();
          const expiresAt = new Date(Math.min(createdAt + remote.expiresInMs, createdAt + remote.maxLifetimeMs)).toISOString();
          const persisted = await repository.setRuntimeSession(
            session.membership.workspace_id,
            session.membership.id,
            id,
            remote.sessionId,
            expiresAt,
            hardExpiresAt,
          );
          if (!persisted) {
            await runtime.closeSession(remote.sessionId).catch(() => {});
            await repository.deleteForUser(session.membership.workspace_id, session.membership.id, id);
            return json({ error: "BROWSER_SESSION_PERSISTENCE_FAILED" }, 503, corsOrigin);
          }
          return json({ session: { id, expiresAt } }, 201, corsOrigin);
        } catch (error) {
          if (remote) await runtime.closeSession(remote.sessionId).catch(() => {});
          await repository.deleteForUser(session.membership.workspace_id, session.membership.id, id);
          if (error instanceof BrowserRuntimeError) return json({ error: error.message }, error.status, corsOrigin);
          return json({ error: "BROWSER_RUNTIME_UNAVAILABLE" }, 503, corsOrigin);
        }
      } catch {
        return json({ error: "BROWSER_SESSION_PERSISTENCE_FAILED" }, 503, corsOrigin);
      }
    }

    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405, corsOrigin);
    const repository = new D1BrowserSessionRepository(env.DB);
    const owned = await repository.getForUser(
      session.membership.workspace_id, session.membership.id, publicSessionId,
    );
    if (!owned) return json({ error: "BROWSER_SESSION_NOT_FOUND" }, 404, corsOrigin);
    if (owned.runtimeSessionId.startsWith("pending:")) {
      return json({ error: "BROWSER_SESSION_INITIALIZING" }, 503, corsOrigin);
    }
    if (owned.expiresAt <= new Date().toISOString() || owned.hardExpiresAt <= new Date().toISOString()) {
      await repository.deleteForUser(session.membership.workspace_id, session.membership.id, publicSessionId);
      return json({ error: "BROWSER_SESSION_EXPIRED" }, 410, corsOrigin);
    }

    if (action === "close") {
      try {
        await runtime.closeSession(owned.runtimeSessionId);
      } catch {
        // Runtime TTL remains the cleanup fallback.
      }
      await repository.deleteForUser(session.membership.workspace_id, session.membership.id, publicSessionId);
      return json({ closed: true }, 200, corsOrigin);
    }

    const idleExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const touched = await repository.touchForUser(
      session.membership.workspace_id, session.membership.id, publicSessionId, idleExpiresAt,
    );
    if (!touched) return json({ error: "BROWSER_SESSION_NOT_FOUND" }, 404, corsOrigin);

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
        return json(await runtime.navigate(owned.runtimeSessionId, target), 200, corsOrigin);
      }
      if (action === "inspect") {
        return json(await runtime.inspect(owned.runtimeSessionId), 200, corsOrigin);
      }
      if (action === "follow-link") {
        const body = await readActionBody();
        const index = body.index;
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= 25) {
          return json({ error: "INVALID_BROWSER_LINK_INDEX" }, 400, corsOrigin);
        }
        return json(await runtime.followLink(owned.runtimeSessionId, index), 200, corsOrigin);
      }
      if (action === "search") {
        const body = await readActionBody();
        const query = typeof body.query === "string" ? body.query.trim() : "";
        if (!query || query.length > 300) return json({ error: "INVALID_SEARCH_QUERY" }, 400, corsOrigin);
        return json(await runtime.search(owned.runtimeSessionId, query), 200, corsOrigin);
      }
      if (action === "screenshot") {
        const image = await runtime.screenshot(owned.runtimeSessionId);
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

    // Do not claim events unless a private sink and its shared secret are configured.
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
