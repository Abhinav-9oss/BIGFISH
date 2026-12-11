import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import type { PlatformStatus } from "@bigfish/contracts";

type Env = { Bindings: { APP_ENV?: string; ALLOWED_ORIGIN?: string; PROVIDER_API_KEY?: string } };
const app = new Hono<Env>();
app.use("*", secureHeaders());
app.use("/v1/*", async (c, next) => {
  const allowedOrigin = c.env.ALLOWED_ORIGIN ?? "http://localhost:5173";
  return cors({ origin: allowedOrigin, allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: ["Content-Type", "Authorization"], maxAge: 600 })(c, next);
});
app.get("/health", (c) => c.json({ ok: true, service: "bigfish-api", environment: c.env.APP_ENV ?? "development" }));
app.get("/v1/status", (c) => {
  const status: PlatformStatus = {
    platform: "BIGFISH", stage: "foundation",
    services: { api: "online", authentication: "not_configured", persistence: "not_configured", intelligence: "planned", providers: "not_configured", localModels: "planned", agents: "planned", memory: "planned" }
  };
  return c.json(status);
});
// Fail closed until authenticated identity, provider adapters, quotas and spend controls exist.
app.post("/v1/intelligence/requests", (c) => c.json({
  error: "INTELLIGENCE_NOT_CONFIGURED",
  message: "The BIGFISH intelligence gateway is not connected yet."
}, 503));
app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));
app.onError((error, c) => {
  console.error("BIGFISH API error", error);
  return c.json({ error: "INTERNAL_ERROR" }, 500);
});
export default app;
