import { alertTopic, consumer, ensureAlertTopic } from '../config/kafka.js';
import pool from '../config/db.js';
import { createIncident, isAlertId, isRecordId, readIncident } from '../incidents.js';

async function processAlert({ topic, partition, message }) {
  async function deadLetter(reason) {
    await pool.query(
      `INSERT INTO dead_letters (topic, partition_id, message_offset, reason, payload)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [topic, partition, message.offset, reason, message.value?.toString().slice(0, 100000) ?? null]);
    console.warn('Alert moved to dead letters:', reason);
  }
  let event;
  try {
    event = JSON.parse(message.value?.toString() ?? '');
  } catch {
    return deadLetter('Invalid JSON');
  }

  const incident = readIncident(event);
  if (!incident || !isAlertId(event?.alert_id) || !isRecordId(event?.created_by)) {
    return deadLetter('Invalid fields');
  }

  try {
    const created = await createIncident(incident, event.created_by, event.alert_id);
    if (created) console.log(`Alert ${event.alert_id} created incident ${created.id}`);
  } catch (error) {
    if (error.code !== '23503') throw error;
    await deadLetter('Referenced user or service is missing');
  }
}

async function stopWorker() {
  await consumer.disconnect();
  await pool.end();
}

try {
  await pool.query('SELECT 1 FROM incidents LIMIT 1');
  await ensureAlertTopic();
  await consumer.connect();
  await consumer.subscribe({ topic: alertTopic, fromBeginning: true });
  await consumer.run({ eachMessage: processAlert });
  process.once('SIGINT', stopWorker);
  process.once('SIGTERM', stopWorker);
  consumer.on(consumer.events.CRASH, ({ payload }) => {
    if (!payload.restart) {
      console.error('Alert worker stopped:', payload.error.message);
      process.exitCode = 1;
      void stopWorker().catch(console.error);
    }
  });
  console.log(`Alert worker listening on ${alertTopic}`);
} catch (error) {
  console.error('Alert worker failed to start:', error.message);
  await stopWorker();
  process.exitCode = 1;
}
