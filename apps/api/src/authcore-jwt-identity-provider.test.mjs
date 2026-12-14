import assert from "node:assert/strict";
import { test } from "node:test";
import { AuthCoreJwtIdentityProvider } from "../.test-dist/authcore-jwt-identity-provider.js";

const encoder = new TextEncoder();
const toBase64Url = (bytes) => Buffer.from(bytes).toString("base64url");
const encodeJson = (value) => toBase64Url(encoder.encode(JSON.stringify(value)));
const now = 1_800_000_000_000;

async function fixture({ claims = {}, header = {}, signWithOtherKey = false, responseStatus = 200, jwkUse = "sig", jwkKeyOps } = {}) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const other = signWithOtherKey
    ? await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])
    : pair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const kid = "kid-" + Math.random().toString(36).slice(2);
  const jwtHeader = { alg: "EdDSA", typ: "JWT", kid, ...header };
  const jwtClaims = {
    iss: "https://auth.example.test",
    sub: "user-1",
    email: "member@example.test",
    name: "Member",
    role: "authenticated",
    exp: Math.floor(now / 1000) + 300,
    ...claims,
  };
  const encodedHeader = encodeJson(jwtHeader);
  const encodedClaims = encodeJson(jwtClaims);
  const signingInput = encodedHeader + "." + encodedClaims;
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, other.privateKey, encoder.encode(signingInput));
  const token = signingInput + "." + toBase64Url(new Uint8Array(signature));
  const url = "https://jwks.example.test/" + kid;
  const fetcher = async () => new Response(JSON.stringify({
    keys: [{ ...jwk, kid, alg: "EdDSA", use: jwkUse, ...(jwkKeyOps ? { key_ops: jwkKeyOps } : {}) }],
  }), { status: responseStatus, headers: { "Content-Type": "application/json" } });
  return { token, url, fetcher, jwk, kid };
}

test("verifies an Ed25519 AUTHCORE token and returns normalized identity", async () => {
  const value = await fixture();
  const provider = new AuthCoreJwtIdentityProvider(
    "https://auth.example.test", value.url, value.fetcher, () => now,
  );
  const result = await provider.verifyAccessToken(value.token);
  assert.deepEqual(result, {
    verified: true,
    identity: {
      subject: "user-1", email: "member@example.test", displayName: "Member",
      role: "authenticated", expiresAt: Math.floor(now / 1000) + 300,
    },
  });
  assert.equal(await provider.checkAvailability(), 1);
});

test("rejects malformed, unsupported, wrong-issuer and invalid-identity tokens", async () => {
  const malformed = new AuthCoreJwtIdentityProvider("issuer", "url", async () => new Response("{}"), () => now);
  assert.deepEqual(await malformed.verifyAccessToken("bad"), { verified: false, reason: "malformed_jwt" });
  const unsupported = await fixture({ header: { alg: "HS256" } });
  assert.deepEqual(await new AuthCoreJwtIdentityProvider("https://auth.example.test", unsupported.url, unsupported.fetcher, () => now)
    .verifyAccessToken(unsupported.token), { verified: false, reason: "unsupported_jwt_header" });
  const wrongIssuer = await fixture({ claims: { iss: "https://evil.example.test" } });
  assert.deepEqual(await new AuthCoreJwtIdentityProvider("https://auth.example.test", wrongIssuer.url, wrongIssuer.fetcher, () => now)
    .verifyAccessToken(wrongIssuer.token), { verified: false, reason: "issuer_mismatch" });
  const unverified = await fixture({ claims: { email_verified: false } });
  assert.deepEqual(await new AuthCoreJwtIdentityProvider("https://auth.example.test", unverified.url, unverified.fetcher, () => now)
    .verifyAccessToken(unverified.token), { verified: false, reason: "email_unverified" });
  const wrongRole = await fixture({ claims: { role: "admin" } });
  assert.deepEqual(await new AuthCoreJwtIdentityProvider("https://auth.example.test", wrongRole.url, wrongRole.fetcher, () => now)
    .verifyAccessToken(wrongRole.token), { verified: false, reason: "role_mismatch" });
});

test("rejects expired, overlong-lived and not-yet-valid tokens", async () => {
  for (const claims of [
    { exp: Math.floor(now / 1000) - 1 },
    { exp: Math.floor(now / 1000) + 3601 },
    { nbf: Math.floor(now / 1000) + 61 },
    { iat: Math.floor(now / 1000) + 61 },
  ]) {
    const value = await fixture({ claims });
    const result = await new AuthCoreJwtIdentityProvider("https://auth.example.test", value.url, value.fetcher, () => now)
      .verifyAccessToken(value.token);
    assert.deepEqual(result, { verified: false, reason: claims.nbf ? "token_not_yet_valid" : claims.iat ? "token_issued_in_future" : "token_expired_or_invalid_exp" });
  }
});

test("reports no auth signing availability when JWKS has no usable signing key", async () => {
  const value = await fixture({ jwkUse: "enc" });
  const provider = new AuthCoreJwtIdentityProvider(
    "https://auth.example.test", value.url, value.fetcher, () => now,
  );
  assert.equal(await provider.checkAvailability(), 0);
});

test("rejects a JWKS key that is not authorized for signatures", async () => {
  const value = await fixture({ jwkUse: "enc" });
  const result = await new AuthCoreJwtIdentityProvider("https://auth.example.test", value.url, value.fetcher, () => now)
    .verifyAccessToken(value.token);
  assert.deepEqual(result, { verified: false, reason: "signing_key_not_found" });
});

test("rejects bad signatures and unavailable or malformed JWKS", async () => {
  const invalidSignature = await fixture({ signWithOtherKey: true });
  assert.deepEqual(await new AuthCoreJwtIdentityProvider("https://auth.example.test", invalidSignature.url, invalidSignature.fetcher, () => now)
    .verifyAccessToken(invalidSignature.token), { verified: false, reason: "signature_invalid" });

  const unavailable = new AuthCoreJwtIdentityProvider("https://auth.example.test", "https://jwks-down.test", async () =>
    new Response("no", { status: 503 }), () => now);
  assert.deepEqual(await unavailable.verifyAccessToken((await fixture()).token), {
    verified: false, reason: "jwks_unavailable",
  });
});

test("rejects configuration gaps and missing required identity claims", async () => {
  const noConfig = new AuthCoreJwtIdentityProvider("", "");
  assert.deepEqual(await noConfig.verifyAccessToken("x.y.z"), { verified: false, reason: "auth_config_missing" });
  const missingEmail = await fixture({ claims: { email: "" } });
  assert.deepEqual(await new AuthCoreJwtIdentityProvider("https://auth.example.test", missingEmail.url, missingEmail.fetcher, () => now)
    .verifyAccessToken(missingEmail.token), { verified: false, reason: "email_missing_or_invalid" });
});


test("refreshes a cached JWKS once when the signing key ID is unknown", async () => {
  const value = await fixture();
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({
        keys: [{ ...value.jwk, kid: "previous-key", alg: "EdDSA", use: "sig" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return value.fetcher();
  };
  const provider = new AuthCoreJwtIdentityProvider(
    "https://auth.example.test", value.url, fetcher, () => now,
  );
  const result = await provider.verifyAccessToken(value.token);
  assert.equal(result.verified, true);
  assert.equal(calls, 2);
});

test("rejects a JWKS key whose key operations do not permit verification", async () => {
  const value = await fixture({ jwkKeyOps: ["encrypt"] });
  const result = await new AuthCoreJwtIdentityProvider(
    "https://auth.example.test", value.url, value.fetcher, () => now,
  ).verifyAccessToken(value.token);
  assert.deepEqual(result, { verified: false, reason: "signing_key_not_found" });
});

test("rejects malformed JWKS documents without accepting an unverified token", async () => {
  const value = await fixture();
  const provider = new AuthCoreJwtIdentityProvider(
    "https://auth.example.test", value.url,
    async () => new Response(JSON.stringify({ keys: "not-an-array" }), { status: 200 }),
    () => now,
  );
  assert.deepEqual(await provider.verifyAccessToken(value.token), {
    verified: false, reason: "jwks_invalid",
  });
});
