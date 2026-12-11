import { runAgentWorker } from "./agent-worker.js";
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
          limitations: ["no_shell", "no_background_processes", "no_host_filesystem", "no_network", "no_cloud_sync"],
        },
        cloudLinux: {
          status: "not_configured",
          capabilities: [],
          reason: "No isolated cloud execution provider is configured.",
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


  if (url.pathname === "/v1/nexus/files" && request.method === "GET") {
    let session;
    try { session = await requireSession(request, env); } catch { return json({ error: "AUTH_VERIFICATION_UNAVAILABLE" }, 503, corsOrigin); }
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    try {
      const rows = await env.DB.prepare(
        "SELECT path,content,revision,created_at,updated_at FROM nexus_files WHERE workspace_id = ? AND user_id = ? ORDER BY path LIMIT 30",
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
    if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > 30) {
      return json({ error: "INVALID_NEXUS_FILE_SET", message: "A workspace must contain between 1 and 30 files." }, 400, corsOrigin);
    }

    const files: Array<{ path: string; content: string }> = [];
    const seenPaths = new Set<string>();
    let totalBytes = 0;
    for (const item of body.files) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return json({ error: "INVALID_NEXUS_FILE" }, 400, corsOrigin);
      const record = item as Record<string, unknown>;
      const path = typeof record.path === "string" ? record.path.trim() : "";
      const content = typeof record.content === "string" ? record.content : "";
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(path) || seenPaths.has(path) || content.length > 50000) {
        return json({ error: "INVALID_NEXUS_FILE", message: "File names must be unique, simple names, and each file must be at most 50,000 characters." }, 400, corsOrigin);
      }
      totalBytes += new TextEncoder().encode(content).byteLength;
      if (totalBytes > 500000) return json({ error: "NEXUS_FILE_SET_TOO_LARGE", message: "The workspace file set is limited to 500 KB." }, 413, corsOrigin);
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
      "SELECT id,name,description,role,status,created_at FROM agents WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(session.membership.workspace_id).all();
    return json({ agents: rows.results ?? [] }, 200, corsOrigin);
  }

  if (url.pathname === "/v1/agents" && request.method === "POST") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    let body: { name?: unknown; description?: unknown; role?: unknown };
    try { body = await request.json() as typeof body; } catch { return json({ error: "INVALID_JSON" }, 400, corsOrigin); }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const role = typeof body.role === "string" ? body.role.trim() : "general";
    if (!name || name.length > 60 || description.length > 500 || !/^[a-z0-9_-]{2,30}$/i.test(role)) return json({ error: "INVALID_AGENT" }, 400, corsOrigin);
    const id = crypto.randomUUID();
    try {
      await env.DB.prepare("INSERT INTO agents (id,workspace_id,name,description,role,status) VALUES (?,?,?,?,?,'draft')")
        .bind(id, session.membership.workspace_id, name, description, role).run();
      return json({ agent: { id, name, description, role, status: "draft" } }, 201, corsOrigin);
    } catch {
      return json({ error: "AGENT_CREATE_FAILED" }, 503, corsOrigin);
    }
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

  if (url.pathname === "/v1/tasks" && request.method === "GET") {
    const session = await requireSession(request, env);
    if (!session) return json({ error: "UNAUTHORIZED" }, 401, corsOrigin);
    const rows = await env.DB.prepare(
      "SELECT id,agent_id,title,status,priority,attempt_count,max_attempts,last_error,created_at,updated_at FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100",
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

  if (request.method === "POST" && url.pathname === "/v1/intelligence/requests") {
    return json({
      error: "INTELLIGENCE_NOT_CONFIGURED",
      message: "The BIGFISH intelligence gateway is not connected yet.",
    }, 503, corsOrigin);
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
