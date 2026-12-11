import { runAgentWorker } from "./agent-worker.js";
import { claimBrowserTask, completeBrowserTask, extendBrowserTaskLease, failBrowserTask } from "./browser-runtime.js";
import type { RuntimeStatusResponse } from "@bigfish/contracts";

interface Env {
  DB: D1Database;
  APP_ENV?: string;
  ALLOWED_ORIGINS?: string;
  AUTHCORE_ISSUER?: string;
  AUTHCORE_JWKS_URL?: string;
  LOCAL_RUNTIME_URL?: string;
  LOCAL_RUNTIME_TOKEN?: string;
  LOCAL_MODEL_ID?: string;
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

  let header: { alg?: string; kid?: string; typ?: string };
  let claims: AuthClaims;
  let signature: Uint8Array;
  try {
    const decodedHeader: unknown = decodeJwtPart<unknown>(parts[0]);
    const decodedClaims: unknown = decodeJwtPart<unknown>(parts[1]);
    if (!decodedHeader || typeof decodedHeader !== "object" || Array.isArray(decodedHeader)) throw new Error("JWT header must be an object");
    if (!decodedClaims || typeof decodedClaims !== "object" || Array.isArray(decodedClaims)) throw new Error("JWT claims must be an object");
    header = decodedHeader as { alg?: string; kid?: string; typ?: string };
    claims = decodedClaims as AuthClaims;
    signature = decodeBase64Url(parts[2]);
  } catch {
    return fail("malformed_jwt");
  }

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

  let keys: AuthJwk[];
  try {
    keys = await loadJwks(env);
  } catch {
    return fail("jwks_unavailable");
  }
  let jwk = keys.find((key) => key.kid === header.kid && key.kty === "OKP" && key.crv === "Ed25519");
  if (!jwk) {
    try {
      keys = await loadJwks(env, true);
    } catch {
      return fail("jwks_unavailable");
    }
    jwk = keys.find((key) => key.kid === header.kid && key.kty === "OKP" && key.crv === "Ed25519");
  }
  if (!jwk) return fail("signing_key_not_found");

  try {
    const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signature,
      new TextEncoder().encode(parts[0] + "." + parts[1]),
    );
    return valid ? claims : fail("signature_invalid");
  } catch {
    return fail("signature_verifier_unavailable");
  }
}
function workspaceIdFor(userId: string): string {
  return "personal_" + userId;
}

async function ensureWorkspace(env: Env, claims: AuthClaims) {
  const userId = claims.sub;
  const email = claims.email.toLowerCase();
  const displayName = typeof claims.name === "string" ? claims.name.slice(0, 100) : null;
  const workspaceId = workspaceIdFor(userId);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id,email,display_name) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET email=excluded.email, display_name=COALESCE(excluded.display_name,users.display_name)",
    ).bind(userId, email, displayName),
    env.DB.prepare(
      "INSERT OR IGNORE INTO workspaces (id,name) VALUES (?,?)",
    ).bind(workspaceId, displayName ? displayName + "'s workspace" : "Personal workspace"),
    env.DB.prepare(
      "INSERT OR IGNORE INTO workspace_members (workspace_id,user_id,role) VALUES (?,?, 'owner')",
    ).bind(workspaceId, userId),
    env.DB.prepare(
      "INSERT OR IGNORE INTO usage_budgets (workspace_id,enabled,daily_limit_usd,per_request_limit_usd) VALUES (?,0,0,0)",
    ).bind(workspaceId),
  ]);
  const [user, workspace] = await Promise.all([
    env.DB.prepare("SELECT id,email,display_name FROM users WHERE id = ?").bind(userId).first<{ id: string; email: string; display_name: string | null }>(),
    env.DB.prepare("SELECT id,name FROM workspaces WHERE id = ?").bind(workspaceId).first<{ id: string; name: string }>(),
  ]);
  if (!user || !workspace) throw new Error("Could not initialize the user's workspace");
  return { user, workspace };
}

async function requireSession(request: Request, env: Env) {
  const claims = await verifyBearer(request, env);
  if (!claims) return null;
  const membership = await env.DB.prepare(
    "SELECT wm.workspace_id, wm.role, u.id, u.email, u.display_name FROM workspace_members wm JOIN users u ON u.id = wm.user_id WHERE wm.user_id = ? AND wm.workspace_id = ?",
  ).bind(claims.sub, workspaceIdFor(claims.sub)).first<{
    workspace_id: string; role: string; id: string; email: string; display_name: string | null;
  }>();
  if (!membership) return null;
  return { claims, membership };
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
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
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

  if (request.method === "GET" && url.pathname === "/v1/runtime/status") {
    let authReason = "unknown";
    const claims = await verifyBearer(request, env, (reason) => { authReason = reason; });
    if (!claims) {
      const verifierUnavailable = ["auth_config_missing", "jwks_unavailable", "signature_verifier_unavailable"].includes(authReason);
      return verifierUnavailable
        ? json({ error: "AUTH_VERIFIER_UNAVAILABLE" }, 503, corsOrigin)
        : json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    }

    let membership;
    try {
      membership = await env.DB.prepare(
        "SELECT workspace_id, role FROM workspace_members WHERE user_id = ? AND workspace_id = ?",
      ).bind(claims.sub, workspaceIdFor(claims.sub)).first<{ workspace_id: string; role: string }>();
    } catch {
      return json({ error: "WORKSPACE_LOOKUP_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!membership) return json({ error: "WORKSPACE_ACCESS_DENIED" }, 403, corsOrigin);

    const status: RuntimeStatusResponse = {
      workspaceId: membership.workspace_id,
      runtimes: {
        browserJavaScript: {
          status: "available",
          scope: "current_browser_tab",
          capabilities: ["javascript"],
          limitations: ["no_shell", "no_background_processes", "no_host_filesystem", "no_network"],
        },
        cloudLinux: {
          status: "not_configured",
          capabilities: [],
          reason: "No isolated cloud execution provider is configured. Cloudflare Containers requires a paid Workers plan and has not been enabled.",
        },
        deviceRuntime: {
          status: "not_connected",
          capabilities: [],
          reason: "No administrator-approved local device connector is paired.",
        },
      },
      updatedAt: new Date().toISOString(),
    };
    return json(status, 200, corsOrigin);
  }

  if (url.pathname === "/v1/nexus/executions" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    try {
      await env.DB.prepare("UPDATE nexus_executions SET status = 'timed_out',updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE workspace_id = ? AND user_id = ? AND status = 'running' AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute')").bind(session.membership.workspace_id, session.membership.id).run();
      const [daily, active, recent] = await Promise.all([
        env.DB.prepare("SELECT COUNT(*) AS count FROM nexus_executions WHERE workspace_id = ? AND user_id = ? AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')").bind(session.membership.workspace_id, session.membership.id).first<{ count: number }>(),
        env.DB.prepare("SELECT COUNT(*) AS count FROM nexus_executions WHERE workspace_id = ? AND user_id = ? AND status = 'running' AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute')").bind(session.membership.workspace_id, session.membership.id).first<{ count: number }>(),
        env.DB.prepare("SELECT id,status,duration_ms,created_at,updated_at FROM nexus_executions WHERE workspace_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 10").bind(session.membership.workspace_id, session.membership.id).all(),
      ]);
      return json({ quota: { runsUsed24Hours: daily?.count ?? 0, runsLimit24Hours: 30, concurrentRuns: active?.count ?? 0, concurrentLimit: 1, timeoutMs: 3000 }, recent: recent.results ?? [] }, 200, corsOrigin);
    } catch {
      return json({ error: "NEXUS_EXECUTIONS_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/nexus/executions" && request.method === "POST") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { executionId?: unknown; action?: unknown; durationMs?: unknown; outputBytes?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const executionId = typeof body.executionId === "string" ? body.executionId : "";
    const action = body.action;
    if (!/^[0-9a-f-]{36}$/i.test(executionId) || !["start", "completed", "failed", "cancelled", "timed_out"].includes(String(action))) {
      return json({ error: "INVALID_EXECUTION_EVENT" }, 400, corsOrigin);
    }
    try {
      await env.DB.prepare("UPDATE nexus_executions SET status = 'timed_out',updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE workspace_id = ? AND user_id = ? AND status = 'running' AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute')").bind(session.membership.workspace_id, session.membership.id).run();
      if (action === "start") {
        const inserted = await env.DB.prepare(
          "INSERT INTO nexus_executions (id,workspace_id,user_id,runtime,status) SELECT ?,?,?,'browser_javascript','running' WHERE (SELECT COUNT(*) FROM nexus_executions WHERE workspace_id = ? AND user_id = ? AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')) < 30 AND (SELECT COUNT(*) FROM nexus_executions WHERE workspace_id = ? AND user_id = ? AND status = 'running' AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute')) < 1"
        ).bind(executionId, session.membership.workspace_id, session.membership.id, session.membership.workspace_id, session.membership.id, session.membership.workspace_id, session.membership.id).run();
        if (!inserted.meta.changes) {
          const [daily, active] = await Promise.all([
            env.DB.prepare("SELECT COUNT(*) AS count FROM nexus_executions WHERE workspace_id = ? AND user_id = ? AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')").bind(session.membership.workspace_id, session.membership.id).first<{ count: number }>(),
            env.DB.prepare("SELECT COUNT(*) AS count FROM nexus_executions WHERE workspace_id = ? AND user_id = ? AND status = 'running' AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute')").bind(session.membership.workspace_id, session.membership.id).first<{ count: number }>(),
          ]);
          if ((daily?.count ?? 0) >= 30) return json({ error: "NEXUS_DAILY_EXECUTION_LIMIT", message: "The browser runtime allows 30 runs per 24 hours on this workspace." }, 429, corsOrigin);
          return json({ error: "NEXUS_EXECUTION_ALREADY_RUNNING", message: "Only one browser execution may run at a time." }, 429, corsOrigin);
        }
        return json({ accepted: true, executionId, limits: { runsPer24Hours: 30, concurrentRuns: 1, timeoutMs: 3000, maxOutputBytes: 160000 } }, 202, corsOrigin);
      }
      const terminalStatus = action as "completed" | "failed" | "cancelled" | "timed_out";
      const durationMs = typeof body.durationMs === "number" && Number.isFinite(body.durationMs) ? Math.max(0, Math.min(3000, Math.round(body.durationMs))) : 0;
      const outputBytes = typeof body.outputBytes === "number" && Number.isFinite(body.outputBytes) ? Math.max(0, Math.min(160000, Math.round(body.outputBytes))) : 0;
      const updated = await env.DB.prepare("UPDATE nexus_executions SET status = ?,duration_ms = ?,output_bytes = ?,updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND workspace_id = ? AND user_id = ? AND status = 'running'").bind(terminalStatus, durationMs, outputBytes, executionId, session.membership.workspace_id, session.membership.id).run();
      if (!updated.meta.changes) return json({ error: "EXECUTION_NOT_FOUND_OR_FINISHED" }, 404, corsOrigin);
      return json({ accepted: true, executionId, status: action }, 200, corsOrigin);
    } catch {
      return json({ error: "NEXUS_EXECUTION_EVENT_FAILED" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/nexus/export" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    try {
      const [files, settings, executions] = await Promise.all([
        env.DB.prepare("SELECT path,content,revision,created_at,updated_at FROM nexus_files WHERE workspace_id = ? AND user_id = ? ORDER BY path LIMIT 100").bind(session.membership.workspace_id, session.membership.id).all(),
        env.DB.prepare("SELECT wallpaper,desktop_state_json,updated_at FROM nexus_settings WHERE workspace_id = ? AND user_id = ?").bind(session.membership.workspace_id, session.membership.id).first<{ wallpaper: string; desktop_state_json: string; updated_at: string }>(),
        env.DB.prepare("SELECT id,runtime,status,duration_ms,output_bytes,created_at,updated_at FROM nexus_executions WHERE workspace_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 100").bind(session.membership.workspace_id, session.membership.id).all(),
      ]);
      let desktopState: unknown = {};
      try { desktopState = JSON.parse(settings?.desktop_state_json ?? "{}"); } catch { desktopState = {}; }
      return json({ schemaVersion: 1, exportedAt: new Date().toISOString(), files: files.results ?? [], executions: executions.results ?? [], settings: { wallpaper: settings?.wallpaper ?? "aurora", desktopState, updatedAt: settings?.updated_at ?? null } }, 200, corsOrigin);
    } catch {
      return json({ error: "NEXUS_EXPORT_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/nexus/workspace" && request.method === "DELETE") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM nexus_files WHERE workspace_id = ? AND user_id = ?").bind(session.membership.workspace_id, session.membership.id),
        env.DB.prepare("DELETE FROM nexus_settings WHERE workspace_id = ? AND user_id = ?").bind(session.membership.workspace_id, session.membership.id),
        env.DB.prepare("DELETE FROM nexus_executions WHERE workspace_id = ? AND user_id = ?").bind(session.membership.workspace_id, session.membership.id),
        env.DB.prepare("INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)").bind(crypto.randomUUID(), session.membership.workspace_id, session.membership.id, "nexus.workspace.deleted", "nexus_workspace", session.membership.workspace_id),
      ]);
      return json({ deleted: true, scope: "nexus_workspace_data" }, 200, corsOrigin);
    } catch {
      return json({ error: "NEXUS_WORKSPACE_DELETE_FAILED" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/nexus/files" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    try {
      const rows = await env.DB.prepare(
        "SELECT path,content,revision,created_at,updated_at FROM nexus_files WHERE workspace_id = ? AND user_id = ? ORDER BY path LIMIT 100",
      ).bind(session.membership.workspace_id, session.membership.id).all();
      return json({ files: rows.results ?? [] }, 200, corsOrigin);
    } catch {
      return json({ error: "NEXUS_FILES_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/nexus/files" && request.method === "PUT") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { files?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > 100) {
      return json({ error: "INVALID_NEXUS_FILE_SET", message: "A workspace must contain between 1 and 100 files." }, 400, corsOrigin);
    }

    const files: Array<{ path: string; content: string }> = [];
    const seenPaths = new Set<string>();
    let totalBytes = 0;
    for (const item of body.files) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return json({ error: "INVALID_NEXUS_FILE" }, 400, corsOrigin);
      const record = item as Record<string, unknown>;
      const path = typeof record.path === "string" ? record.path.trim() : "";
      const content = typeof record.content === "string" ? record.content : "";
      const segments = path.split("/");
      const validPath = path.length <= 240 && segments.length <= 8 && segments.every(segment =>
        segment === ".keep" || /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(segment)
      );
      const contentBytes = new TextEncoder().encode(content).byteLength;
      if (!validPath || seenPaths.has(path) || contentBytes > 100000) {
        return json({ error: "INVALID_NEXUS_FILE", message: "Use unique workspace paths with up to 8 folders; each text file is limited to 100 KB." }, 400, corsOrigin);
      }
      totalBytes += contentBytes;
      if (totalBytes > 2000000) return json({ error: "NEXUS_FILE_SET_TOO_LARGE", message: "The workspace file set is limited to 2 MB." }, 413, corsOrigin);
      seenPaths.add(path);
      files.push({ path, content });
    }

    try {
      const statements = files.map((file) => env.DB.prepare(
        "INSERT INTO nexus_files (workspace_id,user_id,path,content) VALUES (?,?,?,?) ON CONFLICT(workspace_id,user_id,path) DO UPDATE SET content=excluded.content,revision=nexus_files.revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      ).bind(session.membership.workspace_id, session.membership.id, file.path, file.content));
      const placeholders = files.map(() => "?").join(",");
      statements.push(env.DB.prepare(
        `DELETE FROM nexus_files WHERE workspace_id = ? AND user_id = ? AND path NOT IN (${placeholders})`,
      ).bind(session.membership.workspace_id, session.membership.id, ...files.map((file) => file.path)));
      statements.push(env.DB.prepare(
        "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)",
      ).bind(crypto.randomUUID(), session.membership.workspace_id, session.membership.id, "nexus.files.saved", "nexus_workspace", session.membership.workspace_id));
      await env.DB.batch(statements);
      return json({ saved: true, fileCount: files.length, updatedAt: new Date().toISOString() }, 200, corsOrigin);
    } catch {
      return json({ error: "NEXUS_FILES_SAVE_FAILED" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/nexus/settings" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    try {
      const row = await env.DB.prepare(
        "SELECT wallpaper,desktop_state_json FROM nexus_settings WHERE workspace_id = ? AND user_id = ?",
      ).bind(session.membership.workspace_id, session.membership.id).first<{ wallpaper: string; desktop_state_json: string }>();
      let desktopState: unknown = {};
      try { desktopState = JSON.parse(row?.desktop_state_json ?? "{}"); } catch { desktopState = {}; }
      return json({ wallpaper: row?.wallpaper ?? "aurora", desktopState }, 200, corsOrigin);
    } catch {
      return json({ error: "NEXUS_SETTINGS_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/nexus/settings" && request.method === "PUT") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { wallpaper?: unknown; desktopState?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const wallpaper = body.wallpaper;
    if (wallpaper !== undefined && wallpaper !== "aurora" && wallpaper !== "violet" && wallpaper !== "ocean" && wallpaper !== "sunset") {
      return json({ error: "INVALID_NEXUS_SETTING" }, 400, corsOrigin);
    }

    let desktopStateJson: string | null = null;
    if (body.desktopState !== undefined) {
      const state = body.desktopState;
      if (!state || typeof state !== "object" || Array.isArray(state)) return json({ error: "INVALID_NEXUS_DESKTOP_STATE" }, 400, corsOrigin);
      const record = state as Record<string, unknown>;
      if (!Array.isArray(record.windows) || record.windows.length > 8) return json({ error: "INVALID_NEXUS_DESKTOP_STATE" }, 400, corsOrigin);
      const allowedApps = new Set(["code", "files", "settings", "system", "browser", "appstore", "notifications", "runtime"]);
      const windows: Array<{ id: string; x: number; y: number; width: number; height: number; zIndex: number; minimized: boolean; maximized: boolean }> = [];
      const seenApps = new Set<string>();
      for (const item of record.windows) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return json({ error: "INVALID_NEXUS_DESKTOP_STATE" }, 400, corsOrigin);
        const windowState = item as Record<string, unknown>;
        const id = typeof windowState.id === "string" ? windowState.id : "";
        const x = windowState.x;
        const y = windowState.y;
        const width = windowState.width;
        const height = windowState.height;
        const zIndex = windowState.zIndex;
        if (!allowedApps.has(id) || seenApps.has(id) ||
          ![x, y, width, height, zIndex].every(value => typeof value === "number" && Number.isFinite(value)) ||
          (width as number) < 280 || (width as number) > 1600 ||
          (height as number) < 200 || (height as number) > 1200 ||
          Math.abs(x as number) > 3000 || Math.abs(y as number) > 3000 ||
          (zIndex as number) < 0 || (zIndex as number) > 10000 ||
          typeof windowState.minimized !== "boolean" || typeof windowState.maximized !== "boolean") {
          return json({ error: "INVALID_NEXUS_DESKTOP_STATE" }, 400, corsOrigin);
        }
        seenApps.add(id);
        windows.push({
          id, x: x as number, y: y as number, width: width as number, height: height as number,
          zIndex: zIndex as number, minimized: windowState.minimized, maximized: windowState.maximized,
        });
      }
      const activeWindow = record.activeWindow === null || record.activeWindow === undefined
        ? null
        : typeof record.activeWindow === "string" && allowedApps.has(record.activeWindow) && seenApps.has(record.activeWindow)
          ? record.activeWindow
          : null;
      const installedApps = record.installedApps === undefined
        ? ["code", "files", "settings", "system", "browser", "appstore"]
        : Array.isArray(record.installedApps) && record.installedApps.length <= 8 &&
          record.installedApps.every((app): app is string => typeof app === "string" && allowedApps.has(app))
          ? Array.from(new Set(["appstore", ...record.installedApps as string[]]))
          : null;
      if (!installedApps || windows.some(item => !installedApps.includes(item.id))) return json({ error: "INVALID_NEXUS_INSTALLED_APPS" }, 400, corsOrigin);
      desktopStateJson = JSON.stringify({ windows, activeWindow, installedApps });
      if (desktopStateJson.length > 8000) return json({ error: "NEXUS_DESKTOP_STATE_TOO_LARGE" }, 413, corsOrigin);
    }

    try {
      const current = await env.DB.prepare(
        "SELECT wallpaper,desktop_state_json FROM nexus_settings WHERE workspace_id = ? AND user_id = ?",
      ).bind(session.membership.workspace_id, session.membership.id).first<{ wallpaper: string; desktop_state_json: string }>();
      const nextWallpaper = typeof wallpaper === "string" ? wallpaper : current?.wallpaper ?? "aurora";
      const nextDesktopState = desktopStateJson ?? current?.desktop_state_json ?? "{}";
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO nexus_settings (workspace_id,user_id,wallpaper,desktop_state_json) VALUES (?,?,?,?) ON CONFLICT(workspace_id,user_id) DO UPDATE SET wallpaper=excluded.wallpaper,desktop_state_json=excluded.desktop_state_json,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        ).bind(session.membership.workspace_id, session.membership.id, nextWallpaper, nextDesktopState),
        env.DB.prepare(
          "INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)",
        ).bind(crypto.randomUUID(), session.membership.workspace_id, session.membership.id, body.desktopState !== undefined ? "nexus.desktop_state.updated" : "nexus.settings.updated", "nexus_settings", session.membership.workspace_id),
      ]);
      return json({ saved: true, wallpaper: nextWallpaper, desktopState: JSON.parse(nextDesktopState), updatedAt: new Date().toISOString() }, 200, corsOrigin);
    } catch {
      return json({ error: "NEXUS_SETTINGS_SAVE_FAILED" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/projects" && request.method === "GET") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await env.DB.prepare(
      "SELECT id,name,description,status,created_at,updated_at FROM projects WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 100",
    ).bind(session.membership.workspace_id).all();
    return json({ projects: rows.results ?? [] }, 200, corsOrigin);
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
      await env.DB.batch([
        env.DB.prepare("INSERT INTO projects (id,workspace_id,name,description,created_by) VALUES (?,?,?,?,?)")
          .bind(id, session.membership.workspace_id, name, description, session.membership.id),
        env.DB.prepare("INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)")
          .bind(crypto.randomUUID(), session.membership.workspace_id, session.membership.id, "project.created", "project", id),
      ]);
      return json({ project: { id, name, description, status: "active" } }, 201, corsOrigin);
    } catch {
      return json({ error: "PROJECT_CREATE_FAILED" }, 503, corsOrigin);
    }
  }

  if (url.pathname === "/v1/agents" && request.method === "GET") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await env.DB.prepare(
      "SELECT id,name,description,role,status,created_at,json_extract(configuration_json, '$.managerAgentId') AS manager_agent_id,COALESCE(json_extract(configuration_json, '$.allowDelegation'),0) AS allow_delegation,COALESCE(json_extract(configuration_json, '$.allowScheduling'),0) AS allow_scheduling,COALESCE(json_extract(configuration_json, '$.maxConcurrency'),1) AS max_concurrency FROM agents WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(session.membership.workspace_id).all();
    return json({ agents: rows.results ?? [] }, 200, corsOrigin);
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
    if (managerAgentId) {
      const manager = await env.DB.prepare("SELECT id FROM agents WHERE id = ? AND workspace_id = ?")
        .bind(managerAgentId, session.membership.workspace_id).first();
      if (!manager) return json({ error: "AGENT_MANAGER_NOT_FOUND" }, 404, corsOrigin);
    }
    const id = crypto.randomUUID();
    try {
      await env.DB.prepare("INSERT INTO agents (id,workspace_id,name,description,role,configuration_json,status) VALUES (?,?,?,?,?,?,'draft')")
        .bind(id, session.membership.workspace_id, name, description, role, JSON.stringify({ managerAgentId, allowDelegation: body.allowDelegation === true, allowScheduling: body.allowScheduling === true, maxConcurrency: Number.isInteger(body.maxConcurrency) ? Math.min(5, Math.max(1, Number(body.maxConcurrency))) : 1 })).run();
      return json({ agent: { id, name, description, role, manager_agent_id: managerAgentId, allow_delegation: body.allowDelegation === true, allow_scheduling: body.allowScheduling === true, max_concurrency: Number.isInteger(body.maxConcurrency) ? Math.min(5, Math.max(1, Number(body.maxConcurrency))) : 1, status: "draft" } }, 201, corsOrigin);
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
    const agent=await env.DB.prepare("SELECT configuration_json FROM agents WHERE id=? AND workspace_id=?")
      .bind(agentId,session.membership.workspace_id).first<{configuration_json:string}>();
    if (!agent) return json({error:"AGENT_NOT_FOUND"},404,corsOrigin);
    let config:Record<string,unknown>={};
    try { config=JSON.parse(agent.configuration_json) as Record<string,unknown>; } catch { return json({error:"AGENT_CONFIGURATION_INVALID"},409,corsOrigin); }
    const updatedConfig={...config,allowDelegation:body.allowDelegation,allowScheduling:body.allowScheduling,maxConcurrency:Number(body.maxConcurrency)};
    await env.DB.batch([
      env.DB.prepare("UPDATE agents SET configuration_json=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=?")
        .bind(JSON.stringify(updatedConfig),agentId,session.membership.workspace_id),
      env.DB.prepare("INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id,metadata_json) VALUES (?,?,?,?,?,?,?)")
        .bind(crypto.randomUUID(),session.membership.workspace_id,session.membership.id,"agent.policy_updated","agent",agentId,JSON.stringify(updatedConfig)),
    ]);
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
    const updated = await env.DB.prepare("UPDATE agents SET status = ? WHERE id = ? AND workspace_id = ?")
      .bind(status, agentId, session.membership.workspace_id).run();
    if (updated.meta.changes !== 1) return json({ error: "AGENT_NOT_FOUND" }, 404, corsOrigin);
    await env.DB.prepare("INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)")
      .bind(crypto.randomUUID(), session.membership.workspace_id, session.membership.id, "agent." + action + "d", "agent", agentId).run();
    return json({ agentId, status }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/schedules" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await env.DB.prepare(
      "SELECT s.id,s.agent_id,a.name AS agent_name,s.title,s.interval_minutes,s.next_run_at,s.last_run_at,s.status,s.created_at FROM agent_schedules s JOIN agents a ON a.id=s.agent_id AND a.workspace_id=s.workspace_id WHERE s.workspace_id=? ORDER BY s.next_run_at ASC LIMIT 100",
    ).bind(session.membership.workspace_id).all();
    return json({ schedules: rows.results ?? [] }, 200, corsOrigin);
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
    const agent = await env.DB.prepare(
      "SELECT id,configuration_json FROM agents WHERE id=? AND workspace_id=? AND status='active'",
    ).bind(agentId,session.membership.workspace_id).first<{id:string;configuration_json:string}>();
    if (!agent) return json({error:"ACTIVE_AGENT_NOT_FOUND"},404,corsOrigin);
    let config:Record<string,unknown>={};
    try { config=JSON.parse(agent.configuration_json) as Record<string,unknown>; } catch { /* deny on malformed config */ }
    if (config.allowScheduling !== true) return json({error:"AGENT_SCHEDULING_NOT_ALLOWED"},403,corsOrigin);
    const id=crypto.randomUUID();
    try {
      await env.DB.prepare(
        "INSERT INTO agent_schedules (id,workspace_id,agent_id,created_by,title,input_json,interval_minutes,next_run_at) VALUES (?,?,?,?,?,?,?,datetime('now','+' || ? || ' minutes'))",
      ).bind(id,session.membership.workspace_id,agentId,session.membership.id,title,JSON.stringify({instructions}),intervalMinutes,intervalMinutes).run();
      return json({schedule:{id,agent_id:agentId,title,interval_minutes:intervalMinutes,status:"active"},message:"The first run is scheduled after the selected interval."},201,corsOrigin);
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
    const updated=await env.DB.prepare("UPDATE agent_schedules SET status=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=?")
      .bind(status,scheduleId,session.membership.workspace_id).run();
    if (updated.meta.changes!==1) return json({error:"SCHEDULE_NOT_FOUND"},404,corsOrigin);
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
    const [budget, totals] = await Promise.all([
      env.DB.prepare("SELECT enabled,daily_limit_usd,per_request_limit_usd FROM usage_budgets WHERE workspace_id = ?")
        .bind(session.membership.workspace_id).first<{ enabled: number; daily_limit_usd: number; per_request_limit_usd: number }>(),
      env.DB.prepare(
        "SELECT COALESCE((SELECT SUM(actual_cost_usd) FROM usage_records WHERE workspace_id = ? AND date(created_at) = date('now')),0) AS spent, COALESCE((SELECT SUM(reserved_usd) FROM usage_reservations WHERE workspace_id = ? AND status = 'reserved' AND date(created_at) = date('now')),0) AS reserved",
      ).bind(session.membership.workspace_id, session.membership.workspace_id).first<{ spent: number; reserved: number }>(),
    ]);
    return json({
      enabled: budget?.enabled === 1,
      dailyLimitUsd: Number(budget?.daily_limit_usd ?? 0),
      perRequestLimitUsd: Number(budget?.per_request_limit_usd ?? 0),
      spendTodayUsd: Number(totals?.spent ?? 0),
      reservedTodayUsd: Number(totals?.reserved ?? 0),
    }, 200, corsOrigin);
  }

  if (request.method === "GET" && url.pathname === "/v1/memories") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await env.DB.prepare(
      "SELECT id,memory_type,content,metadata_json,source,training_consent,created_at,expires_at FROM memories WHERE workspace_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(session.membership.workspace_id, session.membership.id).all();
    return json({ memories: rows.results ?? [] }, 200, corsOrigin);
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
      await env.DB.batch([
        env.DB.prepare("INSERT INTO memories (id,workspace_id,user_id,scope,memory_type,content,metadata_json,source,training_consent,expires_at) VALUES (?,?,?,'user',?,?,?,'user_created',0,?)")
          .bind(id, session.membership.workspace_id, session.membership.id, memoryType, content, metadata, expiresAt),
        env.DB.prepare("INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)")
          .bind(crypto.randomUUID(), session.membership.workspace_id, session.membership.id, "memory.created", "memory", id),
      ]);
      return json({ memory: { id, memoryType, content, metadata, source: "user_created", trainingConsent: false } }, 201, corsOrigin);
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
    const result = await env.DB.prepare("DELETE FROM memories WHERE id = ? AND workspace_id = ? AND user_id = ? AND scope = 'user'")
      .bind(id, session.membership.workspace_id, session.membership.id).run();
    if (!result.meta.changes) return json({ error: "MEMORY_NOT_FOUND" }, 404, corsOrigin);
    await env.DB.prepare("INSERT INTO audit_events (id,workspace_id,actor_id,action,resource_type,resource_id) VALUES (?,?,?,?,?,?)")
      .bind(crypto.randomUUID(), session.membership.workspace_id, session.membership.id, "memory.deleted", "memory", id).run();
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
    const agent = await env.DB.prepare("SELECT id FROM agents WHERE id=? AND workspace_id=? AND status='active' LIMIT 1")
      .bind(agentId, session.membership.workspace_id).first<{id:string}>();
    if (!agent) return json({ error: "ACTIVE_AGENT_NOT_FOUND" }, 404, corsOrigin);
    const id = crypto.randomUUID();
    const taskType = ["chat","analysis","coding","agent"].includes(String(body.taskType)) ? String(body.taskType) : "chat";
    try {
      await env.DB.batch([
        env.DB.prepare("INSERT INTO tasks (id,workspace_id,agent_id,title,input_json,priority) VALUES (?,?,?,?,?,?)")
          .bind(id, session.membership.workspace_id, agentId, "Intelligence " + taskType + " request", JSON.stringify({ instructions, taskType }), 3),
        env.DB.prepare("INSERT INTO task_events (id,workspace_id,task_id,actor_id,event_type,payload_json) VALUES (?,?,?,?,?,?)")
          .bind(crypto.randomUUID(), session.membership.workspace_id, id, session.membership.id, "intelligence.request_queued", JSON.stringify({ agentId, taskType })),
      ]);
      return json({ requestId: id, taskId: id, status: "queued", execution: "browser_local_runtime" }, 202, corsOrigin);
    } catch { return json({ error: "INTELLIGENCE_REQUEST_QUEUE_FAILED" }, 503, corsOrigin); }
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
  },
};
