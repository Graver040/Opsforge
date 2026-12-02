import pool from './config/db.js';
import transaction from './transaction.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

let nextEmailSlot = 0;

export async function checkDeadlines() {
  return transaction(null, async (client) => {
    const due = await client.query(
      `SELECT incidents.*, services.team_id, teams.lead_id, teams.escalation_user_id,
         incidents.next_escalation_at <= CURRENT_TIMESTAMP AS escalation_due
       FROM incidents JOIN services ON services.id = incidents.service_id
       LEFT JOIN teams ON teams.id = services.team_id
       WHERE incidents.status != 'RESOLVED' AND (
         (incidents.status = 'OPEN' AND acknowledge_by <= CURRENT_TIMESTAMP AND acknowledgement_breached_at IS NULL)
         OR (resolve_by <= CURRENT_TIMESTAMP AND resolution_breached_at IS NULL)
         OR (next_escalation_at <= CURRENT_TIMESTAMP AND escalation_level < 3))
       ORDER BY incidents.id LIMIT 50 FOR UPDATE OF incidents SKIP LOCKED`,
    );
    for (const incident of due.rows) {
      await client.query(
        `UPDATE incidents SET
          acknowledgement_breached_at = CASE WHEN status = 'OPEN' AND acknowledge_by <= CURRENT_TIMESTAMP
            THEN COALESCE(acknowledgement_breached_at, CURRENT_TIMESTAMP) ELSE acknowledgement_breached_at END,
          resolution_breached_at = CASE WHEN resolve_by <= CURRENT_TIMESTAMP
            THEN COALESCE(resolution_breached_at, CURRENT_TIMESTAMP) ELSE resolution_breached_at END
         WHERE id = $1 RETURNING *`, [incident.id]);
      if (!incident.escalation_due ||
          incident.escalation_level >= 3) continue;
      const level = incident.escalation_level + 1;
      const recipient = level === 1
        ? incident.escalation_user_id ?? incident.lead_id ?? incident.created_by
        : level === 2 ? incident.lead_id ?? incident.created_by : incident.created_by;
      const kind = incident.status === 'OPEN' ? 'acknowledgement_escalation' : 'resolution_escalation';
      await client.query(
        `UPDATE incidents SET escalation_level = $2, escalated_at = CURRENT_TIMESTAMP,
           next_escalation_at = CASE WHEN $2 < 3 THEN CURRENT_TIMESTAMP + make_interval(secs => $3) ELSE NULL END
         WHERE id = $1`, [incident.id, level, incident.escalation_seconds]);
      await client.query(
        `INSERT INTO incident_events (incident_id, event_type, details)
         VALUES ($1, 'escalated', $2)`,
        [incident.id, JSON.stringify({ level, recipient_id: recipient, kind })]);
      await client.query(
        `INSERT INTO notification_jobs (incident_id, recipient_id, kind, dedup_key)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [incident.id, recipient, kind, `escalation:${incident.id}:${kind}:${level}`]);
    }
    await client.query('DELETE FROM sessions WHERE expires_at < CURRENT_TIMESTAMP');
    return due.rowCount;
  });
}

export async function resendEmail(payload, key) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_FROM) {
    throw Object.assign(new Error('Resend mode requires RESEND_API_KEY and EMAIL_FROM.'), { retryable: false });
  }
  const rate = Number(process.env.EMAIL_RATE_PER_SECOND || 4);
  if (!Number.isInteger(rate) || rate < 1 || rate > 10) {
    throw Object.assign(new Error('EMAIL_RATE_PER_SECOND must be an integer from 1 to 10.'), { retryable: false });
  }
  const now = performance.now();
  const slot = Math.max(now, nextEmailSlot);
  nextEmailSlot = slot + 1000 / rate;
  if (slot > now) await delay(slot - now);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  if (!response.ok || !result.id) {
    const headerDelay = Number(response.headers.get('retry-after'));
    const retryAfter = Number.isFinite(headerDelay) && headerDelay > 0 ? headerDelay : 0;
    throw Object.assign(new Error(`Resend rejected notification (HTTP ${response.status}).`), {
      retryable: (response.status === 408 || response.status === 429 || response.status >= 500) && retryAfter < 82800,
      retryAfterSeconds: retryAfter,
    });
  }
  return result.id;
}

async function claimNotification(jobId = null, version = null) {
  return transaction(null, async (client) => {
    const jobs = await client.query(
      `SELECT * FROM notification_jobs WHERE status = 'pending'
       AND available_at <= CURRENT_TIMESTAMP
       AND (lease_until IS NULL OR lease_until <= CURRENT_TIMESTAMP)
       AND ($1::bigint IS NULL OR id = $1)
       AND ($2::integer IS NULL OR dispatch_version = $2)
       ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`, [jobId, version]);
    if (!jobs.rowCount) return null;
    const job = jobs.rows[0];
    if (job.attempts >= 5 ||
        (job.first_attempt_at && Date.now() - new Date(job.first_attempt_at).getTime() > 23 * 60 * 60 * 1000)) {
      await client.query(
        `UPDATE notification_jobs SET status = 'failed', lease_until = NULL, lease_token = NULL,
           last_error = 'Retry limit or window exceeded; inspect provider records before resending.'
         WHERE id = $1`,
        [job.id]);
      return { skipped: true, status: 'failed' };
    }
    const result = await client.query(
      `SELECT incidents.*, users.email FROM incidents
       JOIN users ON users.id = $2 WHERE incidents.id = $1 FOR UPDATE OF incidents`,
      [job.incident_id, job.recipient_id]);
    const incident = result.rows[0];
    const obsolete = !incident ||
      (job.kind !== 'resolved' && incident.status === 'RESOLVED') ||
      (['created', 'assigned'].includes(job.kind) && job.recipient_id !== incident.assigned_to) ||
      (job.kind === 'acknowledgement_escalation' && incident.status !== 'OPEN');
    if (obsolete) {
      await client.query("UPDATE notification_jobs SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP WHERE id = $1", [job.id]);
      return { skipped: true, status: 'cancelled' };
    }
    const payload = job.delivery_payload ?? {
      from: process.env.EMAIL_FROM || 'OpsForge <preview@example.com>',
      to: [incident.email],
      subject: `[OpsForge ${incident.severity}] ${job.kind}: Incident #${incident.id}`,
      text: `${incident.title}\n\n${incident.description}\n\nOpen the Incident Desk: ${process.env.APP_URL || 'http://localhost:3000'}\nIncident #${incident.id}`,
    };
    const leaseToken = randomUUID();
    const claimed = await client.query(
      `UPDATE notification_jobs SET delivery_payload = $2, lease_token = $3,
         lease_until = CURRENT_TIMESTAMP + INTERVAL '30 seconds', attempts = attempts + 1,
         first_attempt_at = COALESCE(first_attempt_at, CURRENT_TIMESTAMP)
       WHERE id = $1 RETURNING *`, [job.id, JSON.stringify(payload), leaseToken]);
    return claimed.rows[0];
  });
}

export async function deliverNotification(jobId, version, send = resendEmail) {
  const job = await claimNotification(jobId, version);
  if (!job) {
    if (!jobId) return null;
    const result = await pool.query('SELECT status, dispatch_version FROM notification_jobs WHERE id = $1', [jobId]);
    if (!result.rowCount) return { status: 'missing' };
    const current = result.rows[0];
    if (current.dispatch_version !== version) return { status: 'stale' };
    return { status: current.status === 'pending' ? 'busy' : current.status };
  }
  if (job.skipped) return { status: job.status };
  const mode = process.env.NOTIFICATION_MODE || 'preview';
  let providerId;
  try {
    if (!['preview', 'resend'].includes(mode)) throw new Error('NOTIFICATION_MODE must be preview or resend.');
    providerId = mode === 'resend'
      ? await send(job.delivery_payload, `opsforge/${job.dedup_key}`) : null;
  } catch (error) {
    const retry = job.attempts < 5 && error.retryable !== false;
    const retryAfter = Math.min(82799, Math.max(0, Number(error.retryAfterSeconds) || 0));
    const result = await pool.query(
      `UPDATE notification_jobs SET status = $3, last_error = $4,
         available_at = CURRENT_TIMESTAMP + make_interval(secs => $5),
         lease_token = NULL, lease_until = NULL,
         dispatch_version = CASE WHEN $3 = 'pending' THEN dispatch_version + 1 ELSE dispatch_version END,
         published_at = NULL,
         publish_token = NULL, publish_lease_until = NULL
       WHERE id = $1 AND lease_token = $2`,
      [job.id, job.lease_token, retry ? 'pending' : 'failed',
        String(error.message).slice(0, 500),
        Math.max(retryAfter, Math.min(3600, 30 * 2 ** (job.attempts - 1)))]);
    return { status: result.rowCount ? (retry ? 'retry' : 'failed') : 'stale' };
  }

  const completed = await transaction(null, async (client) => {
    const completed = await client.query(
      `UPDATE notification_jobs SET status = $3, provider_id = $4,
         completed_at = CURRENT_TIMESTAMP, last_error = NULL,
         lease_token = NULL, lease_until = NULL
       WHERE id = $1 AND lease_token = $2 RETURNING id`,
      [job.id, job.lease_token, mode === 'resend' ? 'sent' : 'preview', providerId]);
    if (completed.rowCount) await client.query(
      `INSERT INTO incident_events (incident_id, event_type, details)
       VALUES ($1, $2, $3)`,
      [job.incident_id, mode === 'resend' ? 'email_accepted' : 'email_preview',
        JSON.stringify({ notification_id: job.id, recipient_id: job.recipient_id, kind: job.kind })]);
    return completed.rowCount > 0;
  });
  return { status: completed ? (mode === 'resend' ? 'sent' : 'preview') : 'stale' };
}

export async function deliverOne(send = resendEmail) {
  return Boolean(await deliverNotification(null, null, send));
}

export async function queueStats() {
  const result = await pool.query(
    'SELECT status, COUNT(*)::int AS count FROM notification_jobs GROUP BY status');
  return result.rows;
}
