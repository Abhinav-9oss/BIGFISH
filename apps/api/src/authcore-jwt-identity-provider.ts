import type {
  IdentityProvider,
  IdentityVerificationResult,
  VerifiedIdentity,
} from "@bigfish/contracts";

type AuthJwk = JsonWebKey & { kid?: string; use?: string; alg?: string; key_ops?: string[] };
interface JwksDocument { keys?: AuthJwk[]; }
interface AuthClaims {
  sub?: unknown;
  email?: unknown;
  name?: unknown;
  role?: unknown;
  iss?: unknown;
  exp?: unknown;
  iat?: unknown;
  nbf?: unknown;
  emailVerified?: unknown;
  email_verified?: unknown;
}
interface FetchLike {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}
interface CachedJwks { keys: AuthJwk[]; expiresAt: number; }

const jwksCache = new Map<string, CachedJwks>();

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function decodePart<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T;
}

function isSigningKey(key: AuthJwk, kid: string): boolean {
  return key.kid === kid && key.kty === "OKP" && key.crv === "Ed25519" &&
    (key.use === undefined || key.use === "sig") &&
    (key.alg === undefined || key.alg === "EdDSA") &&
    (key.key_ops === undefined || key.key_ops.includes("verify"));
}

function rejected(reason: string): IdentityVerificationResult {
  return { verified: false, reason };
}

/** AUTHCORE's Ed25519 JWT adapter. Other identity systems can implement IdentityProvider. */
export class AuthCoreJwtIdentityProvider implements IdentityProvider {
  constructor(
    private readonly issuer: string,
    private readonly jwksUrl: string,
    private readonly fetcher: FetchLike = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async loadJwks(force = false): Promise<AuthJwk[]> {
    if (!this.issuer || !this.jwksUrl) throw new Error("auth_config_missing");
    const cacheKey = this.issuer + "\n" + this.jwksUrl;
    const cached = jwksCache.get(cacheKey);
    if (!force && cached && cached.expiresAt > this.now()) return cached.keys;
    const response = await this.fetcher(this.jwksUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("jwks_unavailable");
    const document = await response.json() as JwksDocument;
    if (!Array.isArray(document.keys) || document.keys.length === 0) throw new Error("jwks_invalid");
    jwksCache.set(cacheKey, { keys: document.keys, expiresAt: this.now() + 5 * 60 * 1000 });
    return document.keys;
  }

  async checkAvailability(): Promise<number> {
    const keys = await this.loadJwks();
    return keys.filter((key) => typeof key.kid === "string" && isSigningKey(key, key.kid)).length;
  }

  async verifyAccessToken(token: string): Promise<IdentityVerificationResult> {
    if (!this.issuer || !this.jwksUrl) return rejected("auth_config_missing");
    if (!token || token.length > 12000) return rejected("malformed_jwt");
    const parts = token.split(".");
    if (parts.length !== 3) return rejected("malformed_jwt");

    try {
      const header = decodePart<{ alg?: string; kid?: string; typ?: string }>(parts[0]);
      const claims = decodePart<AuthClaims>(parts[1]);
      if (header.alg !== "EdDSA" || !header.kid ||
          (header.typ !== undefined && header.typ !== "JWT" && header.typ !== "at+jwt")) {
        return rejected("unsupported_jwt_header");
      }
      if (claims.iss !== this.issuer) return rejected("issuer_mismatch");
      if (typeof claims.sub !== "string" || !claims.sub) return rejected("subject_missing");
      if (typeof claims.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(claims.email)) {
        return rejected("email_missing_or_invalid");
      }
      if (claims.role !== "authenticated") return rejected("role_mismatch");
      if (claims.emailVerified === false || claims.email_verified === false) return rejected("email_unverified");

      const nowSeconds = Math.floor(this.now() / 1000);
      if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) ||
          claims.exp <= nowSeconds || claims.exp > nowSeconds + 60 * 60) {
        return rejected("token_expired_or_invalid_exp");
      }
      if (typeof claims.nbf === "number" && claims.nbf > nowSeconds + 60) return rejected("token_not_yet_valid");
      if (typeof claims.iat === "number" && claims.iat > nowSeconds + 60) return rejected("token_issued_in_future");

      let keys = await this.loadJwks();
      let jwk = keys.find((key) => isSigningKey(key, header.kid!));
      if (!jwk) {
        keys = await this.loadJwks(true);
        jwk = keys.find((key) => key.kid === header.kid && key.kty === "OKP" && key.crv === "Ed25519");
      }
      if (!jwk) return rejected("signing_key_not_found");

      const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
      const valid = await crypto.subtle.verify(
        { name: "Ed25519" },
        publicKey,
        decodeBase64Url(parts[2]),
        new TextEncoder().encode(parts[0] + "." + parts[1]),
      );
      if (!valid) return rejected("signature_invalid");

      const identity: VerifiedIdentity = {
        subject: claims.sub,
        email: claims.email,
        displayName: typeof claims.name === "string" ? claims.name.slice(0, 100) : null,
        role: "authenticated",
        expiresAt: claims.exp,
      };
      return { verified: true, identity };
    } catch (error) {
      return rejected(error instanceof Error && error.message === "jwks_unavailable"
        ? "jwks_unavailable"
        : error instanceof Error && error.message === "jwks_invalid"
          ? "jwks_invalid"
          : "verifier_exception");
    }
  }
}
