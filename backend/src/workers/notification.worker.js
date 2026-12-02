import { setTimeout as delay } from 'node:timers/promises';
import pool from '../config/db.js';
import { startNotificationConsumer } from '../notification-consumer.js';
import { rabbitConfig } from '../config/rabbitmq.js';

const stop = new AbortController();
let consumer;
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());

try {
  const config = rabbitConfig();
  await pool.query('SELECT dispatch_version FROM notification_jobs LIMIT 1');
  console.log(`Email worker starting: concurrency ${config.prefetch}, mode ${process.env.NOTIFICATION_MODE || 'preview'}.`);
  let failures = 0;
  while (!stop.signal.aborted) {
    try {
      consumer = await startNotificationConsumer({
        onError: () => console.error('Notification processing interrupted; unacknowledged messages will be redelivered.'),
      });
      failures = 0;
      console.log(`Email worker consuming ${config.queue}.`);
      await Promise.race([
        consumer.closed,
        new Promise((resolve) => {
          if (stop.signal.aborted) resolve();
          else stop.signal.addEventListener('abort', resolve, { once: true });
          consumer.closed.then(() => stop.signal.removeEventListener('abort', resolve));
        }),
      ]);
    } catch {
      console.error('RabbitMQ email worker disconnected. Retrying connection.');
    } finally {
      await consumer?.close();
      consumer = undefined;
    }
    if (!stop.signal.aborted) {
      failures += 1;
      await delay(Math.min(1000 * 2 ** Math.min(failures - 1, 4), 15000), undefined,
        { signal: stop.signal }).catch(() => {});
    }
  }
} catch (error) {
  console.error('Email worker startup failed:', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
