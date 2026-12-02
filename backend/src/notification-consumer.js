import { openRabbitSession } from './config/rabbitmq.js';
import { deliverNotification, resendEmail } from './operations.js';
import { deferNotification } from './notification-outbox.js';
import { isRecordId } from './incidents.js';

export async function startNotificationConsumer({ send = resendEmail, onError = () => {} } = {}) {
  const session = await openRabbitSession();
  const tasks = new Set();
  let consumerTag;
  async function deadLetter(message, command, reason) {
    await session.publish(session.config.deadQueue, {
      job_id: command?.job_id ?? null, version: command?.version ?? null, reason,
    }, message.properties.messageId);
    session.channel.ack(message);
  }

  async function handle(message) {
    let command;
    try {
      if (message.content.length > 4096) throw new Error('Too large');
      command = JSON.parse(message.content.toString());
      if (!isRecordId(command?.job_id) || !Number.isInteger(command.version) || command.version < 0 ||
          command.version > 2147483647) throw new Error('Invalid command');
    } catch {
      return deadLetter(message, null, 'Malformed notification command');
    }
    const result = await deliverNotification(command.job_id, command.version, send);
    if (result.status === 'failed') return deadLetter(message, command, 'Notification failed permanently, exhausted attempts, or exceeded its retry window');
    if (result.status === 'busy') await deferNotification(command.job_id, command.version);
    session.channel.ack(message);
  }

  try {
    await session.channel.prefetch(session.config.prefetch);
    const result = await session.channel.consume(session.config.queue, (message) => {
      if (!message) { void session.close(); return; }
      const task = handle(message).catch((error) => {
        onError(error);
        void session.close();
      }).finally(() => tasks.delete(task));
      tasks.add(task);
    }, { noAck: false });
    consumerTag = result.consumerTag;
  } catch (error) {
    await session.close();
    throw error;
  }

  return {
    closed: session.closed,
    config: session.config,
    async close() {
      if (session.isOpen) await session.channel.cancel(consumerTag).catch(() => {});
      await Promise.allSettled([...tasks]);
      await session.close();
    },
  };
}
