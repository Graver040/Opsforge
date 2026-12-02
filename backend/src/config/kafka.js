import { Kafka, Partitioners } from 'kafkajs';

export const alertTopic = process.env.KAFKA_ALERT_TOPIC || 'opsforge.alerts.received';

const kafka = new Kafka({
  clientId: 'opsforge',
  brokers: (process.env.KAFKA_BROKERS || 'localhost:9092').split(',').map((broker) => broker.trim()).filter(Boolean),
  connectionTimeout: 3000,
  requestTimeout: 5000,
  retry: { retries: 2 },
});

export const producer = kafka.producer({
  allowAutoTopicCreation: false,
  createPartitioner: Partitioners.DefaultPartitioner,
});
export const consumer = kafka.consumer({
  groupId: process.env.KAFKA_CONSUMER_GROUP || 'opsforge-alert-worker',
  allowAutoTopicCreation: false,
});

export async function ensureAlertTopic() {
  const admin = kafka.admin();
  try {
    await admin.connect();
    await admin.createTopics({ topics: [{ topic: alertTopic, numPartitions: 1, replicationFactor: 1 }] });
  } finally {
    await admin.disconnect();
  }
}
