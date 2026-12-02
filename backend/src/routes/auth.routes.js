import { Router } from 'express';
import { randomBytes, createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';
import pool from '../config/db.js';
import requireAuth from '../middleware/auth.middleware.js';
import loginRateLimit from '../middleware/loginRateLimit.middleware.js';

const router = Router();

router.post('/register', loginRateLimit, async (request, response) => {
  const { name, email, password } = request.body ?? {};

  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
    return response.status(400).json({ error: 'Name must contain 1 to 100 characters.' });
  }

  if (typeof email !== 'string' || email.trim().length > 255 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return response.status(400).json({ error: 'Enter a valid email address.' });
  }

  if (typeof password !== 'string' || password.length < 8 ||
      Buffer.byteLength(password, 'utf8') > 72) {
    return response.status(400).json({ error: 'Password must have at least 8 characters and at most 72 bytes.' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await pool.query(
      `INSERT INTO users (name, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, name, email, created_at`,
      [name.trim(), email.trim().toLowerCase(), passwordHash],
    );

    return response.status(201).json({ user: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') {
      return response.status(409).json({ error: 'An account with this email already exists.' });
    }

    console.error('Registration failed:', error.message);
    return response.status(500).json({ error: 'Unable to register. Please try again.' });
  }
});

router.post('/login', loginRateLimit, async (request, response) => {
  const { email, password } = request.body ?? {};

  if (typeof email !== 'string' || !email.trim() || email.trim().length > 255 ||
      typeof password !== 'string' || !password ||
      Buffer.byteLength(password, 'utf8') > 72) {
    return response.status(400).json({ error: 'Provide an email and a password of at most 72 bytes.' });
  }

  try {
    const result = await pool.query(
      'SELECT id, name, email, role, password_hash FROM users WHERE email = $1',
      [email.trim().toLowerCase()],
    );
    const user = result.rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return response.status(401).json({ error: 'Invalid email or password.' });
    }

    const token = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const session = await pool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, CURRENT_TIMESTAMP + INTERVAL '24 hours')
       RETURNING expires_at`,
      [tokenHash, user.id],
    );

    response.set('Cache-Control', 'no-store');
    return response.json({
      token,
      expires_at: session.rows[0].expires_at,
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
    });
  } catch (error) {
    console.error('Login failed:', error.message);
    return response.status(500).json({ error: 'Unable to log in. Please try again.' });
  }
});

router.get('/me', requireAuth, (request, response) => {
  response.json({ user: request.user });
});

router.post('/logout', requireAuth, async (request, response) => {
  try {
    await pool.query('DELETE FROM sessions WHERE token_hash = $1', [request.sessionTokenHash]);
    return response.status(204).end();
  } catch (error) {
    console.error('Logout failed:', error.message);
    return response.status(500).json({ error: 'Unable to log out. Please try again.' });
  }
});

export default router;
