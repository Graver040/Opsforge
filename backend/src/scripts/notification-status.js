import pool from '../config/db.js';
import { openRabbitSession } from '../config/rabbitmq.js';
import { queueStats } from '../operations.js';

let session;
try {
  session = await openRabbitSession();
  const [email, dead, notifications, outbox] = await Promise.all([
    session.channel.checkQueue(session.config.queue),
    session.channel.checkQueue(session.config.deadQueue),
    queueStats(),
    pool.query("SELECT COUNT(*)::int AS count FROM notification_jobs WHERE status = 'pending' AND published_at IS NULL"),
  ]);
  console.log(JSON.stringify({
    email_queue: { ready: email.messageCount, consumers: email.consumerCount },
    dead_letters: dead.messageCount, unpublished_jobs: outbox.rows[0].count, notifications,
  }, null, 2));
} catch {
  console.error('Unable to read notification status. Check PostgreSQL, RabbitMQ, and .env.');
  process.exitCode = 1;
} finally {
  await session?.close();
  await pool.end();
}
