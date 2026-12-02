import pool from '../config/db.js';

try {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) throw new Error('Usage: npm run admin -- your-email@example.com');
  const result = await pool.query("UPDATE users SET role = 'admin' WHERE email = $1 RETURNING id", [email]);
  if (!result.rowCount) throw new Error('Register this account first.');
  console.log('Administrator access granted to the requested local account.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
