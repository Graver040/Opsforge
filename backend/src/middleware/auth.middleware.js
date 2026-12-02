import { createHash } from 'node:crypto';
import pool from '../config/db.js';

export default async function requireAuth(request, response, next) {
  response.set('Cache-Control', 'no-store');
  const authorization = request.get('Authorization') ?? '';
  const match = /^Bearer ([a-f0-9]{64})$/i.exec(authorization);

  if (!match) {
    return response.status(401).json({ error: 'A valid Bearer token is required.' });
  }

  const tokenHash = createHash('sha256').update(match[1]).digest('hex');

  try {
    const result = await pool.query(
      `SELECT users.id, users.name, users.email, users.role
       FROM sessions
       JOIN users ON users.id = sessions.user_id
       WHERE sessions.token_hash = $1
         AND sessions.expires_at > CURRENT_TIMESTAMP`,
      [tokenHash],
    );

    if (!result.rows[0]) {
      return response.status(401).json({ error: 'Session is invalid or expired. Log in again.' });
    }

    request.user = result.rows[0];
    request.sessionTokenHash = tokenHash;
    return next();
  } catch (error) {
    console.error('Session verification failed:', error.message);
    return response.status(500).json({ error: 'Unable to verify session. Please try again.' });
  }
}
