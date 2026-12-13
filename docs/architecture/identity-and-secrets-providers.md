# Identity and secret provider boundaries

BIGFISH application code depends on the provider-neutral `IdentityProvider` and
`SecretProvider` contracts in `@bigfish/contracts`. Provider-specific token claims,
environment bindings and secret storage remain inside adapters.

## Identity

The current adapter is `AuthCoreJwtIdentityProvider`. It verifies Ed25519 JWTs using
the configured AUTHCORE issuer and JWKS endpoint, then returns only the normalized
`VerifiedIdentity` fields required by the application:

- subject
- email
- display name
- authenticated role
- token expiry

The adapter preserves strict algorithm, issuer, subject, email, role, verified-email,
expiration, not-before, issued-at and signature checks. It refreshes JWKS once when a
key ID is unknown and caches keys for five minutes, scoped by issuer and JWKS URL.

A future identity provider can implement `IdentityProvider` without changing workspace
or API route logic. Any replacement must preserve equivalent verification guarantees;
a provider switch must never silently weaken token validation.

## Secrets

The current `EnvironmentSecretProvider` is a read-only adapter for the Worker runtime's
secret bindings. It exposes only these named secret types:

- `local_runtime_token`
- `browser_runtime_token`
- `outbox_delivery_secret`

It does not enumerate environment bindings, expose arbitrary variable names, or write
secrets to D1. A future managed-vault adapter can implement the same contract. Secret
rotation and access policy remain deployment responsibilities; values must never be
logged or committed to source control.

## Failure behavior

- Missing or invalid identity configuration rejects authentication.
- Invalid signatures, unsupported algorithms, wrong issuers, expired tokens and
  unverified-email claims fail closed.
- Missing runtime secrets leave the corresponding feature unavailable; there is no
  insecure default token and no automatic paid-provider fallback.
- Provider adapters must not include token or secret values in thrown error messages.

This change defines and wires the provider ports; it does not provision a new identity
provider, secret vault, deployment binding or credential.
