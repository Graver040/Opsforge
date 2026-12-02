import { Router } from 'express';
import pool from '../config/db.js';
import transaction from '../transaction.js';
import { isRecordId } from '../incidents.js';
import requireAuth from '../middleware/auth.middleware.js';
import { requireAdmin, requireOperator } from '../middleware/roles.js';

const router = Router();
router.use(requireAuth);

router.get('/users', async (request, response) => {
  const result = await pool.query('SELECT id, name, email, role FROM users ORDER BY name, id');
  response.json({ users: result.rows });
});

router.patch('/users/:id/role', requireAdmin, async (request, response) => {
  const { role } = request.body ?? {};
  if (!isRecordId(request.params.id) || !['admin', 'operator', 'viewer'].includes(role)) {
    return response.status(400).json({ error: 'Provide a valid user ID and role.' });
  }
  if (request.params.id === request.user.id) {
    return response.status(409).json({ error: 'Ask another administrator to change your role.' });
  }
  const result = await pool.query('UPDATE users SET role = $2 WHERE id = $1 RETURNING id, name, role',
    [request.params.id, role]);
  if (!result.rowCount) return response.status(404).json({ error: 'User not found.' });
  response.json({ user: result.rows[0] });
});

router.get('/', async (request, response) => {
  const result = await pool.query(
    `SELECT teams.*, COALESCE(
       (SELECT json_agg(json_build_object('id', users.id::text, 'name', users.name))
        FROM team_members JOIN users ON users.id = team_members.user_id
        WHERE team_id = teams.id), '[]') AS members
     FROM teams ORDER BY name`,
  );
  response.json({ teams: result.rows });
});

router.post('/', requireOperator, async (request, response) => {
  const { name } = request.body ?? {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
    return response.status(400).json({ error: 'Team name must contain 1-100 characters.' });
  }
  const team = await transaction(request.user.id, async (client) => {
    const result = await client.query('INSERT INTO teams (name, lead_id) VALUES ($1, $2) RETURNING *',
      [name.trim(), request.user.id]);
    await client.query('INSERT INTO team_members (team_id, user_id) VALUES ($1, $2)',
      [result.rows[0].id, request.user.id]);
    return result.rows[0];
  });
  response.status(201).json({ team });
});

router.post('/:id/members', requireOperator, async (request, response) => {
  const { user_id, escalation = false } = request.body ?? {};
  if (!isRecordId(request.params.id) || !isRecordId(user_id) || typeof escalation !== 'boolean') {
    return response.status(400).json({ error: 'Provide team/user IDs and an optional escalation boolean.' });
  }
  const result = await transaction(request.user.id, async (client) => {
    const team = await client.query('SELECT * FROM teams WHERE id = $1 FOR UPDATE', [request.params.id]);
    if (!team.rowCount) return 404;
    if (team.rows[0].lead_id !== request.user.id && request.user.role !== 'admin') return 403;
    await client.query('INSERT INTO team_members (team_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [request.params.id, user_id]);
    if (escalation) await client.query('UPDATE teams SET escalation_user_id = $2 WHERE id = $1',
      [request.params.id, user_id]);
    return 204;
  });
  if (result === 204) return response.status(204).end();
  return response.status(result).json({ error: result === 404 ? 'Team not found.' : 'Only the team lead or an administrator can manage members.' });
});

export default router;
