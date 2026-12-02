# Viva demonstration

Before presenting, run the schema setup and full regression test. Start local
PostgreSQL, Redis, RabbitMQ, and Kafka, then use npm run dev:full from the project root.
For a manual-only demo use npm run dev:all. Open localhost:3000.

## Five-minute workflow

1. Sign in and show Services. Explain that payment-api is a monitored system,
   not one of OpsForge's own deployable microservices.
2. Show Teams and service ownership: primary on-call, team lead, and escalation
   contact. Create an incident and show the automatically assigned responder.
3. Acknowledge and resolve the incident. Open Details and show the timeline,
   timestamps, notification previews, and a short postmortem.
4. Show search and paging. Explain that the server searches the full history
   and returns a bounded page, instead of downloading every incident.
5. For an automated demonstration, send a Kafka alert and refresh after the
   worker processes it. Explain that 202 means accepted by the stream.

## SLA demonstration

Use an administrator account to set acknowledgement to 10 seconds, resolution
to 30 seconds, and escalation interval to 10 seconds for a demo severity.
Create a fresh incident, leave it open, and refresh after the deadline. Show
the SLA-breached event and escalation recipient. Acknowledge it to stop the
acknowledgement phase. Restore normal policy values after the demonstration.

Use preview email mode unless real recipient addresses and Resend sender
settings have deliberately been configured.

## Explainable engineering choices

- PostgreSQL stores permanent records; Redis stores temporary rate counters.
- Kafka decouples alert acceptance from incident processing.
- The notification queue survives restarts and uses retry backoff.
- PostgreSQL records notification intent atomically; RabbitMQ distributes the
  email tasks, and Resend performs delivery. Explain all three responsibilities.
- The relay uses publisher confirms; consumers acknowledge after saving outcomes.
- Bounded prefetch and per-worker request pacing protect the email provider.
- Database constraints prevent duplicate alert incidents.
- Notification network I/O happens without holding an incident row lock.
- Short leases recover interrupted jobs; provider idempotency limits duplicate
  submissions, but does not establish universal exactly-once delivery.
- Role checks are enforced by the backend, not just hidden frontend buttons.
- The API and workers are independently runnable parts of a modular application.

If asked whether this is production-ready, describe the tested single-workspace
scope and remaining deployment/tenancy work accurately. Show tests rather than
claiming unmeasured speed improvements.
