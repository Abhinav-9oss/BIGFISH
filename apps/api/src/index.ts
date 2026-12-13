import { runAgentWorker } from "./agent-worker.js";
import { handleShadowEnvironmentRequest } from "./shadow-environments.js";
import { handleOutboundWorkerRequest } from "./outbound-worker.js";
import { claimBrowserTask, completeBrowserTask, extendBrowserTaskLease, failBrowserTask } from "./browser-runtime.js";
import { BrowserRuntimeError, HttpBrowserRuntime } from "./browser-execution-client.js";
import { D1WorkspaceRepository } from "./d1-workspace-repository.js";

interface Env {
  DB: D1Database;
  APP_ENV?: string;
  ALLOWED_ORIGINS?: string;
  AUTHCORE_ISSUER?: string;
  AUTHCORE_JWKS_URL?: string;
  LOCAL_RUNTIME_URL?: string;
  LOCAL_RUNTIME_TOKEN?: string;
  TERMINAL_TICKET_SECRET?: string;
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

type TerminalTicketPayload = {
  v: 1; sub: string; workspaceId: string; sessionId: string;
  origin: string; nonce: string; iat: number; exp: number;
};

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

async function signTerminalTicket(payload: TerminalTicketPayload, secret: string): Promise<string> {
  const encoded = encodeBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(encoded)));
  return encoded + "." + encodeBase64Url(signature);
}

async function verifyTerminalTicket(ticket: string, secret: string): Promise<TerminalTicketPayload | null> {
  if (ticket.length > 4096 || secret.length < 32) return null;
  const parts = ticket.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("HMAC", key, decodeBase64Url(parts[1]), new TextEncoder().encode(parts[0]))) return null;
    const payload = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0]))) as TerminalTicketPayload;
    const now = Math.floor(Date.now() / 1000);
    if (payload.v !== 1 || typeof payload.sub !== "string" || !payload.sub ||
      typeof payload.workspaceId !== "string" || !/^personal_[a-zA-Z0-9_-]{1,100}$/.test(payload.workspaceId) ||
      typeof payload.sessionId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(payload.sessionId) ||
      typeof payload.origin !== "string" || typeof payload.nonce !== "string" || !/^[a-f0-9]{32,64}$/.test(payload.nonce) ||
      !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) || payload.exp <= now ||
      payload.iat > now + 5 || payload.exp - payload.iat > 45 || payload.exp - now > 45) return null;
    return payload;
  } catch { return null; }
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

  if (url.pathname.startsWith("/v1/shadow/environments")) {
    let session;
    try { session = await requireSession(request, env); } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const shadowResponse = await handleShadowEnvironmentRequest(
      request, env.DB, session.membership.workspace_id, session.membership.id, json, corsOrigin,
    );
    if (shadowResponse) return shadowResponse;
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

  if (request.method === "POST" && url.pathname === "/v1/terminal/ticket") {
    let session;
    try { session = await requireSession(request, env); } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    if (!env.TERMINAL_TICKET_SECRET || env.TERMINAL_TICKET_SECRET.length < 32) {
      return json({ error: "TERMINAL_TICKET_SERVICE_NOT_CONFIGURED" }, 503, corsOrigin);
    }
    if (!corsOrigin) return json({ error: "ORIGIN_REQUIRED" }, 403, corsOrigin);
    let body: Record<string, unknown>;
    try { body = await request.json() as Record<string, unknown>; }
    catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(sessionId)) {
      return json({ error: "INVALID_TERMINAL_SESSION" }, 400, corsOrigin);
    }
    const now = Math.floor(Date.now() / 1000);
    const nonceBytes = crypto.getRandomValues(new Uint8Array(24));
    const nonce = Array.from(nonceBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const payload: TerminalTicketPayload = {
      v: 1, sub: session.membership.id, workspaceId: session.membership.workspace_id,
      sessionId, origin: corsOrigin, nonce, iat: now, exp: now + 30,
    };
    const ticket = await signTerminalTicket(payload, env.TERMINAL_TICKET_SECRET);
    return json({ ticket, expiresAt: payload.exp }, 200, corsOrigin);
  }

  if (request.method === "GET" && url.pathname === "/v1/terminal/ws") {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "WEBSOCKET_UPGRADE_REQUIRED" }, 426, corsOrigin);
    }
    if (!corsOrigin || !env.TERMINAL_TICKET_SECRET || !env.LOCAL_RUNTIME_URL) {
      return json({ error: "TERMINAL_TRANSPORT_NOT_CONFIGURED" }, 503, corsOrigin);
    }
    const ticket = url.searchParams.get("ticket") ?? "";
    const payload = await verifyTerminalTicket(ticket, env.TERMINAL_TICKET_SECRET);
    if (!payload || payload.origin !== corsOrigin) return json({ error: "TERMINAL_TICKET_INVALID_OR_EXPIRED" }, 401, corsOrigin);
    const target = env.LOCAL_RUNTIME_URL.replace(/\/+$/, "") + "/v1/terminal/ws";
    try {
      return await fetch(target, { headers: {
        Upgrade: "websocket",
        Origin: corsOrigin,
        "X-BIGFISH-Terminal-Ticket": ticket,
      } });
    } catch {
      return json({ error: "TERMINAL_RUNTIME_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  const terminalCheckpointMatch=url.pathname.match(/^\/v1\/terminal\/sessions\/([^/]+)\/checkpoint$/);
  if(terminalCheckpointMatch&&(request.method==="GET"||request.method==="POST")){
    let session;try{session=await requireSession(request,env);}catch{return json({error:"AUTH_VERIFICATION_UNAVAILABLE"},503,corsOrigin);}
    if(!session)return json({error:"UNAUTHORIZED"},401,corsOrigin);
    if(!env.LOCAL_RUNTIME_URL||!env.LOCAL_RUNTIME_TOKEN)return json({error:"TERMINAL_RUNTIME_NOT_CONFIGURED"},503,corsOrigin);
    let sessionId:string;
    try{sessionId=decodeURIComponent(terminalCheckpointMatch[1]);}
    catch{return json({error:"INVALID_TERMINAL_SESSION"},400,corsOrigin);}
    if(!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(sessionId))return json({error:"INVALID_TERMINAL_SESSION"},400,corsOrigin);
    const runtimeUrl=env.LOCAL_RUNTIME_URL.replace(/\/+$/,""),workspaceId=session.membership.workspace_id;
    const headers={Authorization:"Bearer "+env.LOCAL_RUNTIME_TOKEN,Accept:"application/json",
      ...(request.method==="POST"?{"Content-Type":"application/json"}:{})};
    try{
      const target=runtimeUrl+"/v1/terminal/sessions/"+encodeURIComponent(sessionId)+"/checkpoint"+
        (request.method==="GET"?"?workspaceId="+encodeURIComponent(workspaceId):"");
      let init:RequestInit;
      if(request.method==="GET")init={method:"GET",headers,signal:AbortSignal.timeout(8000)};
      else{
        let body:Record<string,unknown>;
        try{const parsed=await request.json();if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))return json({error:"INVALID_JSON"},400,corsOrigin);body=parsed as Record<string,unknown>;}
        catch{return json({error:"INVALID_JSON"},400,corsOrigin);}
        init={method:"POST",headers,body:JSON.stringify({...body,sessionId,workspaceId}),signal:AbortSignal.timeout(8000)};
      }
      const upstream=await fetch(target,init),payload=await upstream.json().catch(()=>({error:"TERMINAL_RUNTIME_INVALID_RESPONSE"}));
      return json(payload,upstream.status,corsOrigin);
    }catch{return json({error:"TERMINAL_RUNTIME_UNAVAILABLE"},503,corsOrigin);}
  }

  if ((url.pathname === "/v1/terminal/execute" && request.method === "POST") ||
      (url.pathname === "/v1/terminal/sessions" && request.method === "GET")) {
    let session;
    try { session = await requireSession(request, env); } catch {
      return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin);
    }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    if (!env.LOCAL_RUNTIME_URL || !env.LOCAL_RUNTIME_TOKEN) {
      return json({ error: "TERMINAL_RUNTIME_NOT_CONFIGURED" }, 503, corsOrigin);
    }
    const runtimeUrl = env.LOCAL_RUNTIME_URL.replace(/\/+$/, "");
    const headers = {
      Authorization: "Bearer " + env.LOCAL_RUNTIME_TOKEN,
      Accept: "application/json",
      ...(request.method === "POST" ? { "Content-Type": "application/json" } : {}),
    };
    try {
      let target: string;
      let init: RequestInit;
      if (request.method === "GET") {
        target = runtimeUrl + "/v1/terminal/sessions?workspaceId=" + encodeURIComponent(session.membership.workspace_id);
        init = { method: "GET", headers, signal: AbortSignal.timeout(8000) };
      } else {
        let body: Record<string, unknown>;
        try { body = await request.json() as Record<string, unknown>; }
        catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        const commandId = typeof body.commandId === "string" ? body.commandId : "";
        const command = typeof body.command === "string" ? body.command : "";
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(sessionId) ||
            !/^[a-zA-Z0-9-]{8,80}$/.test(commandId) || !command.trim() || command.length > 1000) {
          return json({ error: "INVALID_TERMINAL_REQUEST" }, 400, corsOrigin);
        }
        target = runtimeUrl + "/v1/terminal/execute";
        init = {
          method: "POST", headers,
          body: JSON.stringify({ workspaceId: session.membership.workspace_id, sessionId, commandId, command }),
          signal: AbortSignal.timeout(8000),
        };
      }
      const upstream = await fetch(target, init);
      const payload = await upstream.json().catch(() => ({ error: "TERMINAL_RUNTIME_INVALID_RESPONSE" }));
      return json(payload, upstream.status, corsOrigin);
    } catch {
      return json({ error: "TERMINAL_RUNTIME_UNAVAILABLE" }, 503, corsOrigin);
    }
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
        const fresh = Date.parse(node.last_seen_at) > Date.now() - 120000;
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
      const saved = await env.DB.prepare("SELECT id FROM compute_nodes WHERE id=? AND workspace_id=? AND owner_id=? AND status='online'").bind(nodeId,session.membership.workspace_id,session.membership.id).first();
      if (!saved) return json({ error: "COMPUTE_NODE_ID_CONFLICT" }, 409, corsOrigin);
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
    const result = await env.DB.prepare(
      "UPDATE compute_nodes SET status=?,last_seen_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND workspace_id=? AND owner_id=? AND status!='revoked'",
    ).bind(nextState,nodeId,session.membership.workspace_id,session.membership.id).run();
    if (result.meta.changes !== 1) return json({ error: "COMPUTE_NODE_NOT_FOUND" }, 404, corsOrigin);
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
  },
};
