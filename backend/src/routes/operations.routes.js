import { Router } from 'express';
import pool from '../config/db.js';
import { queueStats } from '../operations.js';
import requireAuth from '../middleware/auth.middleware.js';
import { requireAdmin } from '../middleware/roles.js';
import { isRecordId } from '../incidents.js';

const router = Router();
router.use(requireAuth);
router.get('/', async (request, response) => {
  const summary = await pool.query(
    `SELECT COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE status != 'RESOLVED')::int AS active,
       COUNT(*) FILTER (WHERE acknowledgement_breached_at IS NOT NULL OR resolution_breached_at IS NOT NULL)::int AS breached
     FROM incidents`);
  const dead = await pool.query('SELECT COUNT(*)::int AS count FROM dead_letters');
  response.json({ summary: summary.rows[0], notifications: await queueStats(), dead_letters: dead.rows[0].count,
    notification_mode: process.env.NOTIFICATION_MODE || 'preview', notification_transport: 'rabbitmq' });
});
router.get('/policies', async (request, response) => {
  response.json({ policies: (await pool.query('SELECT * FROM sla_policies ORDER BY severity')).rows });
});
router.put('/policies/:severity', requireAdmin, async (request, response) => {
  const { acknowledge_seconds, resolve_seconds, escalation_seconds } = request.body ?? {};
  if (!/^SEV-[1-4]$/.test(request.params.severity) ||
      ![acknowledge_seconds, resolve_seconds, escalation_seconds].every(Number.isInteger) ||
      acknowledge_seconds < 10 || acknowledge_seconds > 86400 ||
      resolve_seconds < 10 || resolve_seconds > 604800 ||
      escalation_seconds < 10 || escalation_seconds > 86400) {
    return response.status(400).json({ error: 'Provide integer SLA durations in the allowed ranges (minimum 10 seconds).' });
  }
  await pool.query(
    'UPDATE sla_policies SET acknowledge_seconds = $2, resolve_seconds = $3, escalation_seconds = $4 WHERE severity = $1',
    [request.params.severity, acknowledge_seconds, resolve_seconds, escalation_seconds]);
  response.status(204).end();
});
router.post('/notifications/:id/retry', requireAdmin, async (request, response) => {
  if (!isRecordId(request.params.id)) return response.status(400).json({ error: 'Invalid notification ID.' });
  const result = await pool.query(
    `UPDATE notification_jobs SET status = 'pending', attempts = 0, available_at = CURRENT_TIMESTAMP,
       dispatch_version = dispatch_version + 1, published_at = NULL,
       publish_token = NULL, publish_lease_until = NULL, lease_token = NULL, lease_until = NULL
     WHERE id = $1 AND status = 'failed'
       AND (first_attempt_at IS NULL OR first_attempt_at > CURRENT_TIMESTAMP - INTERVAL '23 hours')
       RETURNING id`, [request.params.id]);
  if (!result.rowCount) return response.status(409).json({ error: 'Only failed notifications less than 23 hours old can be retried safely.' });
  response.status(204).end();
});
router.get('/dead-letters', requireAdmin, async (request, response) => {
  response.json({ dead_letters: (await pool.query(
    'SELECT id, topic, partition_id, message_offset, reason, created_at FROM dead_letters ORDER BY id DESC LIMIT 100')).rows });
});
export default router;
