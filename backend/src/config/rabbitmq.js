import amqp from 'amqplib';
import { randomUUID } from 'node:crypto';

export function rabbitConfig() {
  const prefix = process.env.RABBITMQ_QUEUE_PREFIX || 'opsforge.notifications';
  const prefetch = Number(process.env.NOTIFICATION_CONCURRENCY || 2);
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,99}$/.test(prefix) || prefix.startsWith('amq.')) {
    throw new Error('RABBITMQ_QUEUE_PREFIX must be 1-100 letters, digits, dots, underscores or hyphens, not amq.*.');
  }
  if (!Number.isInteger(prefetch) || prefetch < 1 || prefetch > 10) {
    throw new Error('NOTIFICATION_CONCURRENCY must be an integer from 1 to 10.');
  }
  const url = new URL(process.env.RABBITMQ_URL || 'amqp://guest:guest@127.0.0.1:5672');
  if (!['amqp:', 'amqps:'].includes(url.protocol)) throw new Error('RABBITMQ_URL must use amqp or amqps.');
  if (!url.searchParams.has('heartbeat')) url.searchParams.set('heartbeat', '15');
  return { url: url.toString(), queue: `${prefix}.email`, deadQueue: `${prefix}.dead`, prefetch };
}

export async function openRabbitSession() {
  const config = rabbitConfig();
  const connection = await amqp.connect(config.url, { timeout: 5000 });
  let open = true;
  let channel;
  let closing;
  let resolveClosed;
  const pending = new Map();
  const closed = new Promise((resolve) => { resolveClosed = resolve; });
  function onClose() {
    open = false;
    for (const finish of pending.values()) finish(new Error('RabbitMQ connection closed before confirmation.'));
    resolveClosed();
  }
  connection.on('error', () => {});
  connection.once('close', onClose);
  try {
    channel = await connection.createConfirmChannel();
    channel.on('error', () => {});
    channel.once('close', onClose);
    channel.on('return', (message) => {
      pending.get(message.properties.correlationId)?.(new Error('RabbitMQ could not route the notification command.'));
    });
    await channel.assertQueue(config.queue, { durable: true, arguments: { 'x-queue-type': 'classic' } });
    await channel.assertQueue(config.deadQueue, { durable: true, arguments: { 'x-queue-type': 'classic' } });
  } catch (error) {
    await connection.close().catch(() => {});
    throw error;
  }

  function close() {
    closing ??= (async () => {
      await channel.close().catch(() => {});
      await connection.close().catch(() => {});
    })();
    return closing;
  }

  function publish(queue, body, messageId = randomUUID()) {
    if (!open) return Promise.reject(new Error('RabbitMQ session is closed.'));
    return new Promise((resolve, reject) => {
      const correlationId = randomUUID();
      let confirmed = false;
      let drained = true;
      function finish(error) {
        if (!pending.has(correlationId)) return;
        if (!error && (!confirmed || !drained)) return;
        pending.delete(correlationId);
        clearTimeout(timer);
        channel.removeListener('drain', onDrain);
        if (error) reject(error); else resolve();
      }
      function onDrain() { drained = true; finish(); }
      const timer = setTimeout(() => {
        finish(new Error('RabbitMQ publisher confirmation timed out.'));
        void close();
      }, 5000);
      pending.set(correlationId, finish);
      try {
        drained = channel.sendToQueue(queue, Buffer.from(JSON.stringify(body)), {
          persistent: true, mandatory: true, contentType: 'application/json',
          appId: 'opsforge', messageId, correlationId,
        }, (error) => { confirmed = true; finish(error); });
        if (!drained) channel.once('drain', onDrain);
      } catch (error) {
        finish(error);
      }
    });
  }

  return { config, channel, closed, publish, close, get isOpen() { return open; } };
}
