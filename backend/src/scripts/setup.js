import { readFile } from 'node:fs/promises';
import pool from '../config/db.js';

const client = await pool.connect();
try {
  await client.query('BEGIN');
  await client.query(await readFile(new URL('../../schema.sql', import.meta.url), 'utf8'));
  await client.query('COMMIT');
  console.log('Database schema applied. Existing records preserved.');
} catch (error) {
  await client.query('ROLLBACK');
  console.error('Schema setup failed:', error.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
