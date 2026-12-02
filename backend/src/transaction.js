import pool from './config/db.js';

export default async function transaction(actorId, task) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (actorId) await client.query("SELECT set_config('opsforge.actor_id', $1, true)", [actorId]);
    const result = await task(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
