import { setTimeout as delay } from 'node:timers/promises';
import pool from '../config/db.js';
import { checkDeadlines } from '../operations.js';
import { openRabbitSession } from '../config/rabbitmq.js';
import { publishNotifications } from '../notification-outbox.js';

const stop = new AbortController();
let session;
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());

async function pause(milliseconds) {
  await delay(milliseconds, undefined, { signal: stop.signal }).catch(() => {});
}

async function deadlines() {
  while (!stop.signal.aborted) {
    try { await checkDeadlines(); } catch (error) {
      console.error('Deadline scan failed:', error.message);
    }
    await pause(2000);
  }
}

async function relay() {
  let failures = 0;
  while (!stop.signal.aborted) {
    try {
      if (!session?.isOpen) {
        await session?.close();
        session = await openRabbitSession();
        console.log('Notification outbox connected to RabbitMQ.');
      }
      const count = await publishNotifications(session.publish, session.config.queue);
      failures = 0;
      if (count < 50) await pause(1000);
    } catch {
      console.error('Notification outbox unavailable; jobs remain in PostgreSQL. Retrying.');
      await session?.close();
      session = undefined;
      failures += 1;
      await pause(Math.min(1000 * 2 ** Math.min(failures - 1, 4), 15000));
    }
  }
}

try {
  await pool.query('SELECT dispatch_version FROM notification_jobs LIMIT 1');
  console.log('Operations worker started: SLA tracking and RabbitMQ outbox publishing.');
  await Promise.all([deadlines(), relay()]);
} catch (error) {
  console.error('Operations worker startup failed:', error.message);
  process.exitCode = 1;
} finally {
  await session?.close();
  await pool.end();
}
