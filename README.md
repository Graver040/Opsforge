# OpsForge

OpsForge is an incident management application for one trusted workspace.
Next.js serves the React dashboard on port 3000. Express runs the API on
port 4001, and a Kafka worker turns alerts into incidents. An operations worker
tracks deadlines and publishes the transactional outbox to RabbitMQ. A separate
email worker consumes RabbitMQ commands and delivers through Resend.
See [work.txt](work.txt) for the file-by-file learning log.

## Start locally

For the simplest daily startup, install backend/frontend dependencies and
apply the schema once, then start PostgreSQL, Redis, and RabbitMQ and run from the root:

```sh
npm run dev:all
```

This starts the API, operations worker, email worker, and Next.js together. It checks the API
is ready before starting the UI, prefixes process logs, and stops its children
on Ctrl+C or a failed process. Stop previously running project processes first.
For Kafka, also start your local broker and use `npm run dev:full`.
Neither command starts PostgreSQL, Redis, RabbitMQ, or Kafka itself.
Use BACKEND_PORT and FRONTEND_PORT to override ports; the API proxy follows
the backend port automatically. To run a second isolated test frontend while
your main dev server is running, set OPSFORGE_DIST_DIR=.next-qa.

Requires Node.js 22+, PostgreSQL and Redis, and a PostgreSQL database and user
named `opsforge`. RabbitMQ is needed for notification delivery; the API can
still save incidents and durable outbox records while it is unavailable.
Kafka is only needed for the alert flow.
From the project root, run:

```sh
cd backend
npm install
test -f .env || cp .env.example .env
npm run db:setup
PORT=4001 npm run dev
```

Adjust `backend/.env` to match your local credentials and ports. Open
http://localhost:3000 after starting the frontend below, and sign in or use Create an account. Existing accounts
and records are preserved by setup. To enable the Administration panel for
your own registered account, run this local command, then sign in again:

```sh
npm run admin -- your-email@example.com
```

In a separate terminal, start the Next.js frontend:

```sh
cd /Users/neildavid/Desktop/OpsForge/frontend
npm install
npm run dev
```

Open http://localhost:3000. Once dependencies are installed, you can also run
`npm run dev` from the project root. The original Express-served dashboard
remains on port 4001 as a fallback.

The Next.js App Router lives in frontend/app. Client components in
frontend/components handle the interactive workflows. Requests to /api/*
are proxied to Express, preserving authentication headers. The browser uses
the frontend's own origin, so no CORS configuration is required.

The default API address is http://127.0.0.1:4001. To change it, copy
frontend/.env.example to frontend/.env.local and change BACKEND_URL.
Restart Next.js after a development configuration change; rebuild for production.
This value is server-side configuration, not a NEXT_PUBLIC secret.

For a production frontend build:

```sh
cd /Users/neildavid/Desktop/OpsForge/frontend
npm run build
npm start
```

Run the API and workers separately. The Next.js build does not require the
database, Redis, or Kafka, but signing in and using the dashboard requires
the API and its dependencies. The frontend includes registration, login,
incident search and filtering, details/timeline, assignment, postmortems,
notification retries, services, team ownership, and administrator controls.

Add a service, create an incident, then acknowledge and resolve it. PostgreSQL
saves these records; Redis limits login/registration attempts to five per IP
per minute. Passwords use bcrypt, and only session-token hashes are stored.
Tokens stay in browser memory; reloading the page requires signing in again.

## Enable Kafka alerts

On a Mac with Homebrew:

```sh
brew install kafka
brew services start kafka
kafka-topics --bootstrap-server localhost:9092 --list
```

In a separate terminal in `backend`, run `npm run worker`. It creates the
`opsforge.alerts.received` topic if needed. Once it reports that it is listening,
use **Send Kafka alert** in the dashboard, then refresh to see the incident.

The API returns `202` after Kafka confirms the message, before the worker
saves an incident. To test duplicate delivery via `POST /alerts`, send the
same UUID `alert_id` and the same string `service_id` twice, with a title,
severity, and your Bearer token. Both submissions can return `202`, but only
one incident should be created. Invalid events are logged and skipped by the
worker in the dead_letters table; an unexpected database failure is not
acknowledged as success.

## Run SLA tracking and notifications

Start RabbitMQ locally (no Docker). Install only if it is not already installed:

```sh
brew install rabbitmq
brew services start rabbitmq
```

In one terminal inside backend:

```sh
npm run operations
```

In another terminal inside backend:

```sh
npm run notifications
```

Or run `npm run dev:all` from the project root to start both with the API and UI.

The operations worker scans durable deadlines every two seconds independently
of broker availability. Its outbox relay publishes due notification job IDs
to RabbitMQ in batches of up to 50, reusing a connection and confirm channel.
The email worker consumes pushed messages with manual acknowledgements and
a bounded prefetch (two by default). No PostgreSQL transaction is held open
while publishing to RabbitMQ or calling Resend.

- New incidents route to the service's primary on-call user, or its creator.
- Teams contain members, a lead, and an optional escalation contact.
- Missed acknowledgement escalates to the contact, lead, then incident creator.
- Acknowledgement stops those escalations and starts the resolution phase.
- Missed resolution uses the same three-step escalation chain.
- Notifications recheck incident state before delivery and cancel obsolete work.
- The timeline records status, assignment, SLA breaches, escalation, and email outcomes.
- Resolved incidents support a postmortem.

Administrator SLA edits apply to new incidents. Default acknowledgement targets
are 5 minutes, 15 minutes, 1 hour, and 4 hours for SEV-1 through SEV-4.
For a fast demo, set SEV-1 acknowledgement to 10 seconds, resolution to 30
seconds, and escalation interval to 10 seconds before creating an incident.
Click Refresh to see worker updates; the dashboard does not auto-poll.

## Resend email

By default NOTIFICATION_MODE=preview records notification previews and never
sends email. Previews are visibly distinct from sent notifications.
For real delivery set these values in backend/.env, then restart the API,
operations worker, and email worker so their settings match:

```dotenv
NOTIFICATION_MODE=resend
RESEND_API_KEY=your-real-api-key
EMAIL_FROM=OpsForge <alerts@your-verified-domain.com>
APP_URL=http://localhost:3000
```

Resend requires an API key and an allowed sender/recipient configuration.
Do not commit credentials. Delivery goes to the assigned user's registered
email, or the escalation recipient's email; verify those addresses first.
The worker uses the official POST /emails API and an Idempotency-Key header:
https://resend.com/docs/api-reference/emails/send-email
https://resend.com/docs/dashboard/emails/idempotency-keys

Transient failures retry up to five times with backoff and respect provider
Retry-After. Permanent provider rejection fails immediately. Failed jobs are visible
in incident details, and administrators can retry recent failures. Retries
older than 23 hours require manual investigation because Resend's
idempotency window is 24 hours. Sent means accepted by Resend, not confirmed
inbox delivery. Preview jobs are not automatically resent after enabling email.

Delivery uses a 30-second database lease. The immutable email payload and
attempt count are committed before contacting Resend, so incident updates are
not blocked by provider latency. An interrupted attempt is recovered after
its lease expires, retaining the same payload and idempotency key. Completion
updates check the lease token so a stale worker cannot overwrite a newer claim.
The 23-hour retry window is measured from the first attempt, not queue creation.
Acknowledgement/resolution can cancel work that has not been claimed; a send
already in progress cannot be recalled.

## RabbitMQ notification architecture

```text
Incident transaction -> PostgreSQL notification outbox
                     -> confirmed RabbitMQ email command
                     -> email worker -> Resend -> recipient
```

Configure backend/.env as needed; these defaults also work without adding
new keys to an existing local .env:

```dotenv
RABBITMQ_URL=amqp://guest:guest@127.0.0.1:5672
RABBITMQ_QUEUE_PREFIX=opsforge.notifications
NOTIFICATION_CONCURRENCY=2
EMAIL_RATE_PER_SECOND=4
```

The guest credentials are for a local broker only. Use separate credentials
and amqps for a remote broker. Do not commit credentials.

The durable queues are opsforge.notifications.email and
opsforge.notifications.dead. They contain job IDs, versions, and failure
metadata, not email addresses, API keys, or incident descriptions. The worker
loads the authoritative job and rechecks incident state from PostgreSQL.

Notification rows are created in the incident transaction. The relay marks a
version published only after a persistent message is confirmed and routed.
Interrupted publication can produce duplicates, so the consumer's targeted
database claim and version check prevent a duplicate command from starting a
second normal delivery. Each scheduled retry advances the version, making
old messages harmless. Admin retry also resets outbox publication.

Retry timing stays in PostgreSQL's available_at field. Only due work is
published, so RabbitMQ delivers immediately without TTL head-of-line blocking
or hot nack/requeue loops. If a redelivered job is still leased, the worker
durably reschedules it for lease expiry before acknowledging that command.

Malformed and permanently failed commands are copied to the dead queue with
publisher confirmation before the original is acknowledged. This is an
application-managed dead-letter transfer, not an unconfirmed broker DLX hop.
Transient database errors close the consumer session without acknowledging;
RabbitMQ requeues in-flight commands and the worker reconnects with backoff.

Resend requests are paced to four starts per second per email-worker process
by default, with a separate maximum of two concurrent jobs. Increasing workers
increases the aggregate request rate: keep their combined setting within your
Resend team's limit. Provider rate-limit/quota responses are handled as failures,
not silently discarded.

Inspect the broker and durable job counts:

```sh
cd backend
npm run notifications:status
```

Ready counts exclude in-flight deliveries. Failed email records are visible
in incident details. The dashboard's rejected-alert list is for Kafka's
dead_letters table; RabbitMQ email dead letters are a separate queue.

Queues are durable classic queues on the local broker, not a replicated HA
deployment. Do not delete/recreate a live queue casually: confirmed messages
are not continuously republished. RabbitMQ data storage and PostgreSQL both
need backups in a deployed system.

Protocol references:
[acknowledgements and confirms](https://www.rabbitmq.com/docs/confirms),
[Homebrew setup](https://www.rabbitmq.com/docs/install-homebrew),
[Resend rate-limit headers](https://resend.com/docs/api-reference/rate-limit).

## Reliability and efficient queries

Incident search now runs on the API over all records, not just the latest page.
GET /incidents accepts q, status, before, and limit (1-100). Responses contain
incidents and next_cursor. The Next.js desk requests 25 records at a time.
Apply filters runs a new search; Previous/Next page follow stable descending IDs.
Keyset pagination avoids large OFFSET scans. Substring search still scans
matching text and is not presented as a full-text search engine.

Indexes cover status pagination, pending notification jobs, incident history,
session expiry, and overdue deadlines. PostgreSQL queries and lock waits are
bounded. Redis retries temporary connection loss with a bounded backoff.
The API defaults to 4001, matching the frontend proxy.

Late acknowledgements/resolutions record an SLA breach even if the worker
has not yet scanned the incident. Each incident snapshots its escalation
interval at creation; policy edits do not silently change active schedules.

GET /health checks liveness. GET /ready verifies PostgreSQL and Redis and
returns 503 if either check fails. It does not claim that Kafka or workers
are healthy. Response headers contain X-Request-ID; request logs include
method, path, status, and elapsed milliseconds without credentials or bodies.
Set REQUEST_LOGGING=false to disable these logs.

See docs/DESIGN.md for tradeoffs and docs/DEMO.md for a viva demonstration.

## Permissions and boundaries

- viewer: Read workspace data.
- operator: Create/manage teams, services, incidents, and postmortems.
- admin: Also manage roles, edit SLA policy, inspect dead letters, retry jobs.
- Team leads manage membership; service creators or admins set service ownership.
- Registration creates an operator. Keep this application on a trusted local
  network; inviting public users would require an invitation/admin approval flow.

This is a complete local portfolio workflow, not a production SaaS deployment.
There is one shared workspace, not organization/tenant isolation. On-call is
an explicitly selected member, not a rotating schedule. This implementation
uses email, not Slack/SMS. Alert IDs deduplicate retransmissions, not unrelated
alerts representing the same underlying outage. Dead letters are inspectable;
correct and resubmit a rejected alert rather than automatically replaying it.
Notification delivery uses RabbitMQ with a PostgreSQL transactional outbox;
Redis remains the login limiter.
Deployment, HTTPS, database backups, provider delivery webhooks, correlation
rules, and infrastructure load testing remain deployment/extension work.

## Verification

```sh
cd backend
npm test
TEST_KAFKA=1 npm test
TEST_RABBITMQ=1 npm test
TEST_KAFKA=1 TEST_RABBITMQ=1 npm test
```

Tests require local PostgreSQL and Redis; the second command also requires
Kafka. They create and remove an isolated schema, Redis counter, and Kafka
topic. RabbitMQ tests use a unique queue prefix and remove only their own
queues. Email sends use a mock or explicit preview mode, never the real provider.

The suite covers schema reapplication, auth, viewer permissions, ownership,
incident transitions and history, SLA concurrency, obsolete escalation
cancellation, notification preview/failure/retry, Kafka processing,
deduplication, and dead-letter capture.
The RabbitMQ suite also covers ambiguous publisher confirmations, duplicate
commands, unacknowledged redelivery, busy-lease deferral, Retry-After,
permanent failures, malformed commands, disjoint relay batches, bounded
parallel consumption, and separate real worker processes in preview mode.
