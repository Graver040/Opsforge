import { Router } from 'express';
import pool from '../config/db.js';
import requireAuth from '../middleware/auth.middleware.js';
import { requireOperator } from '../middleware/roles.js';
import { isRecordId } from '../incidents.js';

const router = Router();

router.use(requireAuth);

router.post('/', requireOperator, async (request, response) => {
  const { name, description = '' } = request.body ?? {};

  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
    return response.status(400).json({ error: 'Service name must contain 1 to 100 characters.' });
  }

  if (typeof description !== 'string' || description.length > 2000) {
    return response.status(400).json({ error: 'Description must be text of at most 2000 characters.' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO services (name, description, created_by)
       VALUES ($1, $2, $3)
       RETURNING id, name, description, created_by, created_at`,
      [name.trim().toLowerCase(), description.trim(), request.user.id],
    );

    return response.status(201).json({ service: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') {
      return response.status(409).json({ error: 'A service with this name already exists.' });
    }

    console.error('Service creation failed:', error.message);
    return response.status(500).json({ error: 'Unable to create service. Please try again.' });
  }
});

router.get('/', async (request, response) => {
  try {
    const result = await pool.query(
      `SELECT id, name, description, created_by, created_at, team_id, on_call_id
       FROM services ORDER BY created_at DESC, id DESC LIMIT 100`,
    );

    return response.json({ services: result.rows });
  } catch (error) {
    console.error('Service listing failed:', error.message);
    return response.status(500).json({ error: 'Unable to list services. Please try again.' });
  }
});

router.patch('/:id/ownership', requireOperator, async (request, response) => {
  const { team_id, on_call_id } = request.body ?? {};
  if (!isRecordId(request.params.id) || !isRecordId(team_id) || !isRecordId(on_call_id)) {
    return response.status(400).json({ error: 'Provide service, team, and on-call user IDs.' });
  }
  const service = await pool.query('SELECT * FROM services WHERE id = $1', [request.params.id]);
  if (!service.rowCount) return response.status(404).json({ error: 'Service not found.' });
  if (service.rows[0].created_by !== request.user.id && request.user.role !== 'admin') {
    return response.status(403).json({ error: 'Only the service creator or administrator can set ownership.' });
  }
  const member = await pool.query(
    'SELECT 1 FROM team_members WHERE team_id = $1 AND user_id = $2', [team_id, on_call_id]);
  if (!member.rowCount) return response.status(400).json({ error: 'On-call user must be a member of the selected team.' });
  const result = await pool.query(
    'UPDATE services SET team_id = $2, on_call_id = $3 WHERE id = $1 RETURNING *',
    [request.params.id, team_id, on_call_id]);
  response.json({ service: result.rows[0] });
});

export default router;
