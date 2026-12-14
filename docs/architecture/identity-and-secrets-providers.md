# Identity and secret provider boundaries

BIGFISH application code consumes provider-neutral identity and secret contracts from
`@bigfish/contracts`. Provider-specific JWT claims and environment binding names stay
inside adapters and the API composition root.

## Identity

The current adapter is `AuthCoreJwtIdentityProvider`. It verifies Ed25519 JWTs against
the configured AUTHCORE issuer and JWKS endpoint, then returns only normalized identity
fields: subject, email, display name, authenticated role and token expiry.

The adapter enforces the EdDSA algorithm, supported token type, issuer, subject, valid
email, authenticated role, verified-email rejection, bounded expiry, not-before,
issued-at, signing-key use/algorithm/key-operations and signature checks. JWKS cache
entries are scoped by issuer and URL, expire after five minutes, and are refreshed once
when a signing key ID is unknown. A replacement provider must preserve equivalent
security guarantees and fail closed when verification is unavailable.

## Secrets

The current `EnvironmentSecretProvider` exposes only these named secret bindings:

- `local_runtime_token`
- `browser_runtime_token`
- `worker_agent_token`

It does not enumerate Worker bindings or provide arbitrary-name lookup. Missing and
whitespace-only values are treated as unavailable. Secrets are not stored in D1,
returned to browser clients, or included in error messages.

A future managed-vault adapter can implement the same contract. Rotation and access
policy remain deployment responsibilities; values must never be logged or committed.

## Integration and failure behavior

The API authentication path, local runtime scheduler, browser runtime client and
outbound worker authentication now consume the provider contracts through the
composition root. AUTHCORE and Worker bindings remain the active adapters; this change
does not provision or activate replacement services.

- Missing or invalid identity configuration fails closed.
- Invalid signatures, unsupported algorithms, wrong issuers, expired tokens and
  unverified-email claims reject authentication.
- Missing runtime credentials leave the corresponding capability unavailable.
- No insecure default credential or paid-provider fallback is introduced.

This establishes a replaceable boundary, not a second production identity or secret
provider. Production parity for any replacement requires its own conformance evidence.
