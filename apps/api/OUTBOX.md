# Transactional outbox delivery

The intelligence-request producer writes the task, task event, idempotency completion (when
used), and its versioned outbox event in one D1 batch transaction. Other aggregate mutation
paths do not yet emit outbox events. The outbox dispatcher is deliberately dormant until both
an internal service binding named
`OUTBOX_SINK` and a secret named `OUTBOX_DELIVERY_SECRET` are configured.

## Current event contract

Version 1 currently allows only:

- Type: `intelligence.request_queued`
- Aggregate: `task`
- Payload: `{ taskId, agentId, taskType }`

The payload intentionally excludes prompts, instructions, messages, credentials, cookies,
authorization headers, and model output. Add a new event type only after defining and
testing its versioned schema and reviewing its data classification.

## Sink protocol

The service-binding adapter sends:

- `POST https://bigfish-outbox.internal/v1/events`
- `Authorization: Bearer <OUTBOX_DELIVERY_SECRET>`
- `Idempotency-Key: <stable event id>`
- `Content-Type: application/json`

The sink must authenticate the shared secret, validate the envelope and event schema,
and durably deduplicate by event ID before returning a 2xx response. A 2xx response means
the sink has accepted durable responsibility for the event. Return non-2xx for transient
or permanent failures; the dispatcher retries with bounded exponential backoff and
dead-letters after eight claims.

## Delivery semantics

Delivery is at-least-once, not exactly-once. A sink may receive the same event again if
it accepted the event but the dispatcher lost its lease before recording the acknowledgement.
The stable event ID is therefore mandatory for sink-side deduplication.

Claims use bounded leases and acknowledgements/retries are fenced by the opaque claim
token. A stale worker cannot acknowledge or reschedule a newer worker's claim. Unknown
event types and malformed payloads are not forwarded and eventually enter the dead-letter
state.

## Enabling a sink

Do not configure a public arbitrary URL or a user-controlled destination. Provision a
trusted internal service first, then configure the Worker service binding named
`OUTBOX_SINK` and the matching `OUTBOX_DELIVERY_SECRET` as a secret in the deployment
environment. The secret must be at least 32 characters and must not be committed to Git.
The target service must not log authorization headers or full request bodies.

No sink, secret, queue, or paid provider is provisioned by this repository change. Until
one is deliberately configured and independently tested, events remain durably queued
in D1 and are not marked as published.
