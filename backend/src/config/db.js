import pg from 'pg';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is missing. Set it in backend/.env.');
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 3000,
  idleTimeoutMillis: 30000,
  statement_timeout: 10000,
  lock_timeout: 5000,
});

pool.on('error', (error) => {
  console.error('Unexpected PostgreSQL connection error:', error.message);
});

export default pool;
