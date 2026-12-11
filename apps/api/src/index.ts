interface Env {
  DB: D1Database;
  APP_ENV?: string;
  ALLOWED_ORIGINS?: string;
}

const json = (body: unknown, status = 200, origin?: string | null) => {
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
  return new Response(JSON.stringify(body), { status, headers });
};

async function fetchHandler(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const requestOrigin = request.headers.get("Origin");
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? "http://localhost:5173").split(",").map((value) => value.trim()).filter(Boolean);
  const corsOrigin = requestOrigin && allowedOrigins.includes(requestOrigin) ? requestOrigin : null;

  if (requestOrigin && !corsOrigin) {
    return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
  }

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

  if (request.method === "GET" && url.pathname === "/v1/status") {
    try {
      const tables = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      ).all<{ name: string }>();
      const tableNames = new Set((tables.results ?? []).map((row) => row.name));
      const count = async (table: string): Promise<number> => {
        if (!tableNames.has(table)) return 0;
        const row = await env.DB.prepare(`SELECT COUNT(*) AS total FROM ${table}`).first<{ total: number }>();
        return Number(row?.total ?? 0);
      };
      const [workspaces, projects, agents, tasks, memories] = await Promise.all([
        count("workspaces"), count("projects"), count("agents"), count("tasks"), count("memories"),
      ]);
      return json({
        platform: "BIGFISH",
        stage: "foundation",
        services: {
          api: "online",
          persistence: "online",
          authentication: "not_configured",
          intelligence: "planned",
          providers: "not_configured",
          localModels: "planned",
          agents: "planned",
          memory: "schema_ready",
        },
        metrics: { workspaces, projects, agents, tasks, memories },
        database: { connected: true, tables: tableNames.size },
      }, 200, corsOrigin);
    } catch {
      return json({ error: "STATUS_UNAVAILABLE" }, 503, corsOrigin);
    }
  }

  // This route deliberately remains disabled until authentication, workspace
  // authorization, provider secrets, quotas and spend controls are implemented.
  if (request.method === "POST" && url.pathname === "/v1/intelligence/requests") {
    return json({
      error: "INTELLIGENCE_NOT_CONFIGURED",
      message: "The BIGFISH intelligence gateway is not connected yet.",
    }, 503, corsOrigin);
  }

  return json({ error: "NOT_FOUND" }, 404, corsOrigin);
}

export default { fetch: fetchHandler };
