import { randomUUID } from 'node:crypto';
import pool from './config/db.js';
import transaction from './transaction.js';

export async function publishNotifications(publish, queue, batchSize = 50) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50) {
    throw new Error('Notification batch size must be from 1 to 50.');
  }
  const token = randomUUID();
  const jobs = await transaction(null, async (client) => {
    const result = await client.query(
      `WITH due AS (
         SELECT id FROM notification_jobs
         WHERE status = 'pending' AND published_at IS NULL AND available_at <= CURRENT_TIMESTAMP
           AND (lease_until IS NULL OR lease_until <= CURRENT_TIMESTAMP)
           AND (publish_lease_until IS NULL OR publish_lease_until <= CURRENT_TIMESTAMP)
         ORDER BY available_at, id LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE notification_jobs AS job SET publish_token = $2,
         publish_lease_until = CURRENT_TIMESTAMP + INTERVAL '30 seconds'
       FROM due WHERE job.id = due.id
       RETURNING job.id, job.dispatch_version`, [batchSize, token]);
    return result.rows;
  });
  if (!jobs.length) return 0;

  const results = await Promise.allSettled(jobs.map((job) => publish(queue,
    { job_id: job.id, version: job.dispatch_version }, `${job.id}:${job.dispatch_version}`)));
  const confirmed = jobs.filter((job, index) => results[index].status === 'fulfilled');
  if (confirmed.length) await pool.query(
    `UPDATE notification_jobs job SET published_at = CURRENT_TIMESTAMP,
       publish_token = NULL, publish_lease_until = NULL
     FROM jsonb_to_recordset($1::jsonb) AS sent(id bigint, dispatch_version integer)
     WHERE job.id = sent.id AND job.dispatch_version = sent.dispatch_version
       AND job.publish_token = $2 AND job.status = 'pending'`,
    [JSON.stringify(confirmed), token]);
  await pool.query(
    'UPDATE notification_jobs SET publish_token = NULL, publish_lease_until = NULL WHERE publish_token = $1', [token]);
  if (results.some((result) => result.status === 'rejected')) throw new Error('RabbitMQ did not confirm all notification commands. Outbox retained for retry.');
  return confirmed.length;
}

export async function deferNotification(jobId, version) {
  await pool.query(
    `UPDATE notification_jobs SET dispatch_version = dispatch_version + 1,
       available_at = GREATEST(available_at, COALESCE(lease_until, CURRENT_TIMESTAMP + INTERVAL '2 seconds')),
       published_at = NULL, publish_token = NULL, publish_lease_until = NULL
     WHERE id = $1 AND dispatch_version = $2 AND status = 'pending'`, [jobId, version]);
}
