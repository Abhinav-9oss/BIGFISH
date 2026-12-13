# BIGFISH D1 Reliability Layer — Implementation Notes

## Scope and compatibility

This implementation adds two tables to the existing production D1 migration chain:

- `idempotency_records`
- `outbox_events`

It does not alter existing tables, API routes, AUTHCORE behavior, project features, or deployment configuration. The migration is not applied to production by this pull request.

The D1 adapters live in `apps/api/src/services/d1-reliability.ts`; the service contracts are in `apps/api/src/services/reliability-contracts.ts`.

## Idempotency

Use `createRequestHash(value)` to produce a stable SHA-256 hash of a JSON request. Scope every key to the authenticated `TenantContext`.

`begin()` returns one of:

- `started`: this request owns the reservation and may execute.
- `replay`: return the previously completed response.
- `in_progress`: another request currently owns the key.
- `conflict`: the same key was reused for a different request hash.
- `failed`: the prior execution recorded a terminal failure.

Complete or fail only a pending reservation, and pass the `recordId` returned by `begin()` as the reservation ID. The adapter checks that ID as a fencing token, so a slow worker from an expired reservation cannot overwrite a newer reservation for the same key. Expired records can be removed in bounded batches using `deleteExpired()`. The default retention is 24 hours and the maximum accepted TTL is 30 days.

## Transactional outbox

Create an event with an opaque event ID and a tenant context. The payload is JSON-validated, capped at 128 KiB, and rejects common credential-bearing property names.

For atomic persistence, put the domain statement and `prepareAppend(event)` in the same D1 batch:

```ts
await db.batch([
  domainMutationStatement,
  reliability.outbox.prepareAppend(event),
]);
```

Do not call `append()` after committing the domain mutation if atomic delivery is required.

The publisher claims a bounded set of events using a lease token. Acknowledgement and failure updates require that same token, preventing stale workers from acknowledging another worker's claim. Events are retried with bounded delays and dead-lettered after ten claimed attempts. If the final lease expires before the publisher can record a failure, the next claim cycle moves the event to the dead-letter state with `LEASE_EXPIRED_MAX_ATTEMPTS` rather than leaving it permanently unclaimable. Delivery is at-least-once; consumers must deduplicate by event ID.

## Operational safeguards

- All idempotency operations are workspace-scoped.
- Outbox insertion requires an authenticated tenant context.
- Publisher claim/ack methods are internal service operations and must never be exposed as unauthenticated public routes.
- Event payloads must not contain credentials, access tokens, passwords, or raw provider secrets.
- The migration must be tested against the complete existing D1 baseline before staging or production application.
- This PR does not connect the stores to existing handlers, so existing request behavior remains unchanged.

## Validation

`.github/scripts/test_d1_reliability.py` applies the complete existing D1 migration chain, applies the new production migration, and checks additive schema preservation, workspace-scoped idempotency, expired-key reclamation, outbox leases, token-bound acknowledgement, atomic rollback, and foreign-key integrity.
