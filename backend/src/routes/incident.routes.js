import { Router } from 'express';
import pool from '../config/db.js';
import { createIncident, isRecordId, readIncident } from '../incidents.js';
import requireAuth from '../middleware/auth.middleware.js';
import { requireOperator } from '../middleware/roles.js';
import transaction from '../transaction.js';

const router = Router();
router.use(requireAuth);

router.get('/', async (request, response) => {
  const { before, status, q = '', limit = '50' } = request.query;
  if ((before !== undefined && !isRecordId(before)) ||
      (status !== undefined && !['OPEN', 'ACKNOWLEDGED', 'RESOLVED'].includes(status)) ||
      typeof q !== 'string' || q.length > 200 ||
      typeof limit !== 'string' || !/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 100) {
    return response.status(400).json({ error: 'Use a valid cursor/status, a search up to 200 characters, and a limit from 1 to 100.' });
  }
  const values = [];
  const conditions = [];
  if (before) {
    values.push(before);
    conditions.push(`incidents.id < $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`incidents.status = $${values.length}`);
  }
  if (q.trim()) {
    values.push(q.trim());
    conditions.push(`strpos(lower(incidents.title || ' ' || services.name || ' ' || incidents.id::text), lower($${values.length})) > 0`);
  }
  values.push(Number(limit) + 1);
  const result = await pool.query(
    `SELECT incidents.*, services.name AS service_name,
       assignee.name AS assignee_name
     FROM incidents JOIN services ON services.id = incidents.service_id
     LEFT JOIN users assignee ON assignee.id = incidents.assigned_to
     ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
     ORDER BY incidents.id DESC LIMIT $${values.length}`,
    values,
  );
  const incidents = result.rows.slice(0, Number(limit));
  response.json({
    incidents,
    next_cursor: result.rows.length > Number(limit) ? incidents.at(-1).id : null,
  });
});

router.post('/', requireOperator, async (request, response) => {
  const incident = readIncident(request.body);
  if (!incident) {
    return response.status(400).json({ error: 'Provide a service_id string, title (1-200 characters), severity (SEV-1 to SEV-4), and optional description (up to 2000 characters).' });
  }

  try {
    const created = await createIncident(incident, request.user.id);
    return response.status(201).json({ incident: created });
  } catch (error) {
    if (error.code === '23503' && error.constraint === 'incidents_service_id_fkey') {
      return response.status(404).json({ error: 'Service not found.' });
    }
    throw error;
  }
});

function transition(from, to) {
  return async (request, response) => {
    const { id } = request.params;
    if (!isRecordId(id)) {
      return response.status(400).json({ error: 'Invalid incident ID.' });
    }

    const result = await transaction(request.user.id, (client) => client.query(
      `UPDATE incidents SET status = $3,
         acknowledged_at = CASE WHEN $3 = 'ACKNOWLEDGED' THEN CURRENT_TIMESTAMP ELSE acknowledged_at END,
         resolved_at = CASE WHEN $3 = 'RESOLVED' THEN CURRENT_TIMESTAMP ELSE resolved_at END,
         next_escalation_at = CASE WHEN $3 = 'ACKNOWLEDGED' THEN resolve_by ELSE NULL END,
         escalation_level = CASE WHEN $3 = 'ACKNOWLEDGED' THEN 0 ELSE escalation_level END
       WHERE id = $1 AND status = $2
       RETURNING *`,
      [id, from, to],
    ));
    if (result.rows[0]) return response.json({ incident: result.rows[0] });

    const existing = await pool.query('SELECT id FROM incidents WHERE id = $1', [id]);
    if (!existing.rowCount) return response.status(404).json({ error: 'Incident not found.' });
    return response.status(409).json({ error: `Incident must be ${from} to change to ${to}.` });
  };
}

router.patch('/:id/acknowledge', requireOperator, transition('OPEN', 'ACKNOWLEDGED'));
router.patch('/:id/resolve', requireOperator, transition('ACKNOWLEDGED', 'RESOLVED'));

router.get('/:id', async (request, response) => {
  if (!isRecordId(request.params.id)) return response.status(400).json({ error: 'Invalid incident ID.' });
  const incident = await pool.query('SELECT * FROM incidents WHERE id = $1', [request.params.id]);
  if (!incident.rowCount) return response.status(404).json({ error: 'Incident not found.' });
  const events = await pool.query(
    `SELECT incident_events.*, users.name AS actor_name FROM incident_events
     LEFT JOIN users ON users.id = actor_id WHERE incident_id = $1 ORDER BY incident_events.id`,
    [request.params.id]);
  const notifications = await pool.query(
    `SELECT id, kind, status, attempts, last_error, created_at, completed_at
     FROM notification_jobs WHERE incident_id = $1 ORDER BY id`, [request.params.id]);
  response.json({ incident: incident.rows[0], events: events.rows, notifications: notifications.rows });
});

router.patch('/:id/assign', requireOperator, async (request, response) => {
  const { user_id } = request.body ?? {};
  if (!isRecordId(request.params.id) || !isRecordId(user_id)) {
    return response.status(400).json({ error: 'Provide valid incident and user IDs.' });
  }
  const result = await transaction(request.user.id, (client) => client.query(
    `UPDATE incidents SET assigned_to = $2 WHERE id = $1 AND status != 'RESOLVED'
     AND EXISTS (SELECT 1 FROM users WHERE id = $2 AND role IN ('operator', 'admin'))
     RETURNING *`, [request.params.id, user_id]));
  if (!result.rowCount) return response.status(409).json({ error: 'Choose an active incident and an operator or administrator.' });
  response.json({ incident: result.rows[0] });
});

router.put('/:id/postmortem', requireOperator, async (request, response) => {
  const { postmortem } = request.body ?? {};
  if (!isRecordId(request.params.id) || typeof postmortem !== 'string' || postmortem.length > 20000) {
    return response.status(400).json({ error: 'Provide a valid incident ID and postmortem text up to 20000 characters.' });
  }
  const result = await transaction(request.user.id, (client) => client.query(
    `UPDATE incidents SET postmortem = $2 WHERE id = $1 AND status = 'RESOLVED' RETURNING *`,
    [request.params.id, postmortem.trim()]));
  if (!result.rowCount) return response.status(409).json({ error: 'Resolve the incident before saving a postmortem.' });
  response.json({ incident: result.rows[0] });
});

export default router;
