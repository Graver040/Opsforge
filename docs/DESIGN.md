# OpsForge design decisions

OpsForge coordinates incident response for a single trusted workspace.
The implementation prioritizes a complete, explainable workflow and reliable
state changes over deploying many separate services.

## Responsibilities

Next.js serves the interface on port 3000 and proxies /api calls to Express.
Express authenticates requests and handles user, team, service, and incident
operations. PostgreSQL is the durable source of truth. Redis contains
temporary login/registration rate counters. Kafka carries alert events to an
independent consumer. The operations worker scans deadlines and publishes a
PostgreSQL outbox to RabbitMQ. An email worker consumes those commands and
submits messages to Resend.

The backend is a modular application with separate workers, not a complete
microservices architecture. This keeps development and debugging manageable
while demonstrating asynchronous processing.

## Reliable state changes

The incident state machine is OPEN -> ACKNOWLEDGED -> RESOLVED. A conditional
SQL update checks the current state and changes it atomically; a second
competing acknowledgement cannot overwrite a later state.

Database triggers save incident history and notification jobs in the same
transaction as the incident update. If it fails, none of the related changes
commit. Session lookup, role checks, and parameterized SQL protect mutation
endpoints. Passwords use bcrypt; random session tokens are stored as SHA-256
hashes and expire after 24 hours.

A unique service/alert UUID pair makes Kafka retransmission safe. This handles
duplicate deliveries of the same event; it does not correlate different alerts
that happen to describe the same root cause.

## Deadlines and email delivery

Deadlines are database timestamps. Restarting the operations worker does not
lose them. A late user response records the breach immediately, even when
the scheduler was offline. Each incident keeps the escalation interval that
applied when it was created.

Workers use FOR UPDATE SKIP LOCKED to share work without claiming the same
row simultaneously. Notification delivery first commits a short claim with
the payload, attempt count, and a 30-second lease. Network I/O happens after
the transaction releases database locks. Incident acknowledgement therefore
does not have to wait for an email provider request.

If a worker dies, another can recover after the lease expires. The persisted
payload and Resend idempotency key remain unchanged. The finishing worker must
still own the lease token before writing the outcome. Provider submission is
at-least-once with bounded provider deduplication, not a universal exactly-once
delivery guarantee. Email acceptance does not prove inbox delivery.

Preview mode records a visible outcome without sending real email. Tests mock
the provider and never use real addresses for delivery.

## RabbitMQ and the transactional outbox

The incident transaction creates notification_jobs rows. PostgreSQL therefore
remains the durable audit/status store even if RabbitMQ is offline. A relay
claims at most 50 due unpublished rows using SKIP LOCKED and a short publisher
lease. It publishes ID/version commands through a reused confirm channel,
then records confirmation with a conditional batch update.

The email consumer uses manual acknowledgements and prefetch two. It claims
only the referenced job/version, saves its immutable delivery payload, and
performs provider I/O after committing the claim. Resend calls are also paced
per process. The database remains the authority for attempts and outcomes.

A publish may succeed while its acknowledgement or database update is lost.
Replaying that command is expected. A job/version check and delivery lease
prevent normal duplicate sends, while a stable Resend key covers ambiguous
provider acceptance within its deduplication window.

Transient provider failures commit the next available_at and a new command
version before acknowledging the current message. The relay publishes that
version when due. This keeps one durable work queue and avoids a chain of TTL
retry queues, delayed-message plugins, and immediate requeue loops.
An in-flight leased job is durably deferred to lease expiry.

Malformed commands and terminal failures are transferred with confirmation to
a dedicated dead queue before acknowledging the original. Worker or database
failure leaves deliveries unacknowledged, allowing RabbitMQ redelivery after
connection recovery. Heartbeats, reconnect backoff, bounded batches, and
prefetch provide failure detection and backpressure without unbounded buffers.

The default local classic queues are durable but not replicated. This is a
single-broker academic deployment; quorum replication and shared cross-worker
provider rate budgeting would be deployment extensions. More workers are not
automatically faster if the provider's team-wide rate limit is the bottleneck.

## Efficiency

Incident listing uses descending-ID cursor pagination. A bounded query fetches
one extra row to determine whether another page exists, without a COUNT query
or large OFFSET. Status and cursor queries have supporting indexes. Search
operates over all incident rows, rather than filtering only a truncated browser
list. Substring search remains a deliberate simple implementation; a larger
deployment would need measured full-text/trigram indexing.

Connection pooling reuses PostgreSQL connections. Statement and lock timeouts
bound waits. Notification calls use a 10-second timeout and at most five
automatic attempts. No broad service cache is added that could make ownership
or permission changes stale.

## Evidence and limits

The regression suite uses a temporary schema and Kafka topic. It covers
late SLA responses, concurrency, interrupted notification claims, payload
stability, retry limits, ownership, viewer restrictions, full-history search,
pagination, Kafka consumption, and dead-letter handling.

These tests prove behavior under their scenarios; they are not a production
throughput benchmark. Do not claim measured requests per second or a reduction
in latency without a repeatable load test.

The current boundary remains one workspace with explicit primary on-call
assignment. Production tenancy, invite-only registration, rotating schedules,
provider webhooks, HTTPS deployment, backup recovery, and sustained load tests
are extensions. Keeping these boundaries explicit is part of the design.
