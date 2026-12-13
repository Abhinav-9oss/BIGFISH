export interface BrowserRuntimeSnapshot {
  title: string;
  url: string;
  headings: Array<{ level: number; text: string }>;
  text: string;
  links: Array<{ text: string; href: string; ariaLabel: string }>;
  buttons: Array<{ text: string; ariaLabel: string; disabled: boolean; type: string }>;
  inputs: Array<{ tag: string; type: string; name: string; placeholder: string; ariaLabel: string; disabled: boolean }>;
}

export class BrowserRuntimeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BrowserRuntimeError";
  }
}

export class HttpBrowserRuntime {
  private readonly baseUrl: URL;

  constructor(baseUrl: string, private readonly token: string) {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("Browser runtime URL must use HTTPS and must not contain credentials, query, or fragment");
    }
    if (token.length < 32) throw new Error("Browser runtime token is not configured securely");
    this.baseUrl = new URL(parsed.origin);
  }

  private endpoint(path: string): URL {
    return new URL(path, this.baseUrl);
  }

  private async jsonRequest<T>(path: string, method: "POST" | "DELETE", body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(this.endpoint(path), {
        method,
        headers: {
          Authorization: "Bearer " + this.token,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(25_000),
        redirect: "error",
      });
    } catch {
      throw new BrowserRuntimeError("BROWSER_RUNTIME_UNAVAILABLE", 503);
    }
    const raw = await response.text();
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      throw new BrowserRuntimeError("BROWSER_RUNTIME_INVALID_RESPONSE", 502);
    }
    if (!response.ok) {
      const status = response.status === 401 ? 503 : response.status;
      const code = typeof payload.error === "string" ? payload.error : "BROWSER_RUNTIME_REQUEST_FAILED";
      throw new BrowserRuntimeError(code, status);
    }
    return payload as T;
  }

  async createSession(): Promise<{ sessionId: string; expiresInMs: number; maxLifetimeMs: number }> {
    const result = await this.jsonRequest<{ sessionId?: unknown; expiresInMs?: unknown; maxLifetimeMs?: unknown }>("v1/sessions", "POST", {});
    if (typeof result.sessionId !== "string" || typeof result.expiresInMs !== "number" || result.expiresInMs <= 0 || typeof result.maxLifetimeMs !== "number" || result.maxLifetimeMs <= 0 || result.maxLifetimeMs > 900_000 || result.expiresInMs > result.maxLifetimeMs) {
      throw new BrowserRuntimeError("BROWSER_RUNTIME_INVALID_SESSION", 502);
    }
    return { sessionId: result.sessionId, expiresInMs: result.expiresInMs, maxLifetimeMs: result.maxLifetimeMs };
  }

  async navigate(sessionId: string, url: string): Promise<{ status: number; snapshot: BrowserRuntimeSnapshot }> {
    return this.jsonRequest<{ status: number; snapshot: BrowserRuntimeSnapshot }>("v1/navigate", "POST", { sessionId, url });
  }

  async inspect(sessionId: string): Promise<{ snapshot: BrowserRuntimeSnapshot }> {
    return this.jsonRequest<{ snapshot: BrowserRuntimeSnapshot }>("v1/inspect", "POST", { sessionId });
  }

  async followLink(sessionId: string, index: number): Promise<{ status: number; snapshot: BrowserRuntimeSnapshot }> {
    if (!Number.isInteger(index) || index < 0 || index >= 25) {
      throw new BrowserRuntimeError("INVALID_BROWSER_LINK_INDEX", 400);
    }
    return this.jsonRequest<{ status: number; snapshot: BrowserRuntimeSnapshot }>("v1/follow-link", "POST", { sessionId, index });
  }

  async search(sessionId: string, query: string): Promise<{ status: number; snapshot: BrowserRuntimeSnapshot }> {
    const normalized = query.trim();
    if (!normalized || normalized.length > 300) throw new BrowserRuntimeError("INVALID_SEARCH_QUERY", 400);
    return this.jsonRequest<{ status: number; snapshot: BrowserRuntimeSnapshot }>("v1/search", "POST", { sessionId, query: normalized });
  }

  async input(sessionId: string, action:
    | { kind: "click"; x: number; y: number }
    | { kind: "text"; text: string }
    | { kind: "key"; key: string }
    | { kind: "scroll"; deltaX: number; deltaY: number }
  ): Promise<{ snapshot: BrowserRuntimeSnapshot }> {
    return this.jsonRequest<{ snapshot: BrowserRuntimeSnapshot }>("v1/input", "POST", { sessionId, ...action });
  }

  async screenshot(sessionId: string): Promise<Uint8Array> {
    let response: Response;
    try {
      response = await fetch(this.endpoint("v1/screenshot"), {
        method: "POST",
        headers: { Authorization: "Bearer " + this.token, "Content-Type": "application/json", Accept: "image/png" },
        body: JSON.stringify({ sessionId }),
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
    } catch {
      throw new BrowserRuntimeError("BROWSER_RUNTIME_UNAVAILABLE", 503);
    }
    if (!response.ok) throw new BrowserRuntimeError("BROWSER_SCREENSHOT_FAILED", response.status);
    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > 8 * 1024 * 1024) throw new BrowserRuntimeError("BROWSER_RUNTIME_IMAGE_TOO_LARGE", 413);
    if (!response.headers.get("content-type")?.startsWith("image/png")) {
      throw new BrowserRuntimeError("BROWSER_RUNTIME_INVALID_IMAGE", 502);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length < 8 || bytes.length > 8 * 1024 * 1024
        || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
      throw new BrowserRuntimeError("BROWSER_RUNTIME_INVALID_IMAGE", 502);
    }
    return bytes;
  }

  async closeSession(sessionId: string): Promise<{ closed: boolean }> {
    return this.jsonRequest<{ closed: boolean }>("v1/sessions/" + encodeURIComponent(sessionId), "DELETE");
  }
}
