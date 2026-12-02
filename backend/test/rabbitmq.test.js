import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { rabbitConfig, openRabbitSession } from '../src/config/rabbitmq.js';

async function waitFor(check, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error('Timed out waiting for notification outcome');
}

test('RabbitMQ configuration rejects unsafe concurrency and queue names', () => {
  const previousConcurrency = process.env.NOTIFICATION_CONCURRENCY;
  const previousPrefix = process.env.RABBITMQ_QUEUE_PREFIX;
  try {
    process.env.NOTIFICATION_CONCURRENCY = '1000';
    assert.throws(rabbitConfig, /CONCURRENCY/);
    process.env.NOTIFICATION_CONCURRENCY = '2';
    process.env.RABBITMQ_QUEUE_PREFIX = 'amq.forbidden';
    assert.throws(rabbitConfig, /PREFIX/);
  } finally {
    if (previousConcurrency === undefined) delete process.env.NOTIFICATION_CONCURRENCY;
    else process.env.NOTIFICATION_CONCURRENCY = previousConcurrency;
    if (previousPrefix === undefined) delete process.env.RABBITMQ_QUEUE_PREFIX;
    else process.env.RABBITMQ_QUEUE_PREFIX = previousPrefix;
  }
});

test('RabbitMQ notification pipeline', { skip: process.env.TEST_RABBITMQ !== '1', timeout: 90000 }, async (context) => {
  const schema = 'opsforge_rabbit_' + randomUUID().replaceAll('-', '');
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  let created = false;
  let pool;
  let publisher;
  let consumer;
  await db.connect();
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    created = true;
    await db.query(`SET search_path TO ${schema}`);
    const sql = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
    await db.query(sql);
    await db.query(sql);
    process.env.PGOPTIONS = `-c search_path=${schema}`;
    process.env.RABBITMQ_QUEUE_PREFIX = schema;
    process.env.NOTIFICATION_CONCURRENCY = '2';
    process.env.NOTIFICATION_MODE = 'resend';
    const { publishNotifications } = await import('../src/notification-outbox.js');
    const { startNotificationConsumer } = await import('../src/notification-consumer.js');
    const { createIncident } = await import('../src/incidents.js');
    const { resendEmail } = await import('../src/operations.js');
    pool = (await import('../src/config/db.js')).default;
    publisher = await openRabbitSession();
    const config = publisher.config;
    const user = (await db.query(
      "INSERT INTO users (name, email, password_hash) VALUES ('Rabbit Tester', 'rabbit@example.com', 'unused') RETURNING id")).rows[0];
    const service = (await db.query(
      "INSERT INTO services (name, created_by) VALUES ('rabbit-api', $1) RETURNING id", [user.id])).rows[0];

    async function createJob() {
      const incident = await createIncident({
        service_id: service.id, title: 'Email delivery test', severity: 'SEV-4', description: 'Private incident details',
      }, user.id);
      return (await db.query('SELECT * FROM notification_jobs WHERE incident_id = $1', [incident.id])).rows[0];
    }
    async function jobState(id) {
      return (await db.query('SELECT * FROM notification_jobs WHERE id = $1', [id])).rows[0];
    }
    async function stopConsumer() {
      await consumer?.close();
      consumer = undefined;
    }
    async function deadCount() {
      return (await publisher.channel.checkQueue(config.deadQueue)).messageCount;
    }

    await context.test('confirmed outbox survives ambiguous publish and duplicate commands send once', async () => {
      const job = await createJob();
      await assert.rejects(publishNotifications(async (...args) => {
        await publisher.publish(...args);
        throw new Error('Simulated lost confirmation');
      }, config.queue));
      assert.equal((await jobState(job.id)).published_at, null);
      await publishNotifications(publisher.publish, config.queue);
      let sends = 0;
      consumer = await startNotificationConsumer({ send: async () => {
        sends += 1;
        await delay(50);
        return 'confirmed-provider';
      } });
      await waitFor(async () => (await jobState(job.id)).status === 'sent');
      await stopConsumer();
      assert.equal(sends, 1);
      assert.equal((await jobState(job.id)).attempts, 1);
      assert.equal((await publisher.channel.checkQueue(config.queue)).messageCount, 0);
    });

    await context.test('broker redelivers unacknowledged messages after connection loss', async () => {
      const job = await createJob();
      await publishNotifications(publisher.publish, config.queue);
      const message = await publisher.channel.get(config.queue, { noAck: false });
      assert.ok(message);
      assert.deepEqual(Object.keys(JSON.parse(message.content)), ['job_id', 'version']);
      await publisher.close();
      publisher = await openRabbitSession();
      consumer = await startNotificationConsumer({ send: async () => 'redelivered-provider' });
      await waitFor(async () => (await jobState(job.id)).status === 'sent');
      await stopConsumer();
    });

    await context.test('lease-busy redelivery is deferred durably without a requeue loop', async () => {
      const job = await createJob();
      const payload = { from: 'sender@example.com', to: ['rabbit@example.com'], subject: 'Frozen', text: 'Original payload' };
      await db.query(
        `UPDATE notification_jobs SET lease_token = $2, lease_until = CURRENT_TIMESTAMP + INTERVAL '30 seconds',
           attempts = 1, first_attempt_at = CURRENT_TIMESTAMP, delivery_payload = $3 WHERE id = $1`,
        [job.id, randomUUID(), JSON.stringify(payload)]);
      assert.equal(await publishNotifications(publisher.publish, config.queue), 0);
      await publisher.publish(config.queue, { job_id: job.id, version: job.dispatch_version });
      let sends = 0;
      consumer = await startNotificationConsumer({ send: async (received) => {
        sends += 1;
        assert.deepEqual(received, payload);
        return 'lease-recovered';
      } });
      await waitFor(async () => (await jobState(job.id)).dispatch_version === 1);
      assert.equal(sends, 0);
      const deferred = await jobState(job.id);
      assert.ok(new Date(deferred.available_at) >= new Date(deferred.lease_until));
      await db.query(
        "UPDATE notification_jobs SET lease_until = CURRENT_TIMESTAMP - INTERVAL '1 second', available_at = CURRENT_TIMESTAMP WHERE id = $1", [job.id]);
      await publishNotifications(publisher.publish, config.queue);
      await waitFor(async () => (await jobState(job.id)).status === 'sent');
      await stopConsumer();
      assert.equal(sends, 1);
      assert.equal((await jobState(job.id)).attempts, 2);
    });

    await context.test('provider retries back off and exhaust into a confirmed dead-letter queue', async () => {
      const job = await createJob();
      consumer = await startNotificationConsumer({ send: async () => { throw new Error('Simulated provider outage'); } });
      await publishNotifications(publisher.publish, config.queue);
      await waitFor(async () => (await jobState(job.id)).attempts === 1 && !(await jobState(job.id)).lease_token);
      const retry = await jobState(job.id);
      assert.equal(retry.status, 'pending');
      assert.equal(retry.published_at, null);
      assert.ok(new Date(retry.available_at) > new Date(retry.first_attempt_at));
      assert.equal(await publishNotifications(publisher.publish, config.queue), 0);
      for (let attempt = 2; attempt <= 5; attempt += 1) {
        await db.query('UPDATE notification_jobs SET available_at = CURRENT_TIMESTAMP WHERE id = $1', [job.id]);
        await publishNotifications(publisher.publish, config.queue);
        await waitFor(async () => {
          const current = await jobState(job.id);
          return current.attempts === attempt && !current.lease_token;
        });
      }
      await waitFor(async () => (await deadCount()) === 1);
      await stopConsumer();
      const failed = await jobState(job.id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.attempts, 5);
      const dead = await publisher.channel.get(config.deadQueue, { noAck: true });
      const failure = JSON.parse(dead.content);
      assert.equal(failure.job_id, job.id);
      assert.match(failure.reason, /exhausted/);
      assert.ok(!dead.content.includes(Buffer.from('Private incident details')));
    });

    await context.test('permanent provider rejection dead-letters immediately and Retry-After is respected', async () => {
      const permanent = await createJob();
      consumer = await startNotificationConsumer({ send: async () => {
        throw Object.assign(new Error('Provider rejected recipient'), { retryable: false });
      } });
      await publishNotifications(publisher.publish, config.queue);
      await waitFor(async () => (await deadCount()) === 1);
      await stopConsumer();
      assert.equal((await jobState(permanent.id)).attempts, 1);
      assert.equal((await jobState(permanent.id)).status, 'failed');
      await publisher.channel.get(config.deadQueue, { noAck: true });
      const limited = await createJob();
      consumer = await startNotificationConsumer({ send: async () => {
        throw Object.assign(new Error('Rate limited'), { retryAfterSeconds: 120 });
      } });
      await publishNotifications(publisher.publish, config.queue);
      await waitFor(async () => {
        const job = await jobState(limited.id);
        return job.attempts === 1 && !job.lease_token;
      });
      await stopConsumer();
      const scheduled = await jobState(limited.id);
      assert.ok(new Date(scheduled.available_at) - new Date(scheduled.first_attempt_at) >= 120000);
      await db.query("UPDATE notification_jobs SET status = 'cancelled' WHERE id = $1", [limited.id]);
    });

    await context.test('Resend HTTP errors are classified without sending real email', async () => {
      const previousFetch = globalThis.fetch;
      const previousKey = process.env.RESEND_API_KEY;
      const previousFrom = process.env.EMAIL_FROM;
      try {
        process.env.RESEND_API_KEY = 'test-key-not-real';
        process.env.EMAIL_FROM = 'test@example.com';
        globalThis.fetch = async () => new Response('{"message":"invalid"}', { status: 400 });
        await assert.rejects(resendEmail({}, 'test-permanent'), (error) => error.retryable === false);
        globalThis.fetch = async () => new Response('{"message":"limited"}', { status: 429, headers: { 'retry-after': '120' } });
        await assert.rejects(resendEmail({}, 'test-rate'), (error) => error.retryable && error.retryAfterSeconds === 120);
        globalThis.fetch = async () => new Response('{"message":"limited"}', { status: 429, headers: { 'retry-after': 'invalid' } });
        await assert.rejects(resendEmail({}, 'test-invalid-delay'), (error) => error.retryable && error.retryAfterSeconds === 0);
      } finally {
        globalThis.fetch = previousFetch;
        if (previousKey === undefined) delete process.env.RESEND_API_KEY;
        else process.env.RESEND_API_KEY = previousKey;
        if (previousFrom === undefined) delete process.env.EMAIL_FROM;
        else process.env.EMAIL_FROM = previousFrom;
      }
    });

    await context.test('malformed commands are isolated and obsolete incident emails are cancelled', async () => {
      await new Promise((resolve, reject) => publisher.channel.sendToQueue(config.queue, Buffer.from('not-json'),
        { persistent: true }, (error) => error ? reject(error) : resolve()));
      const job = await createJob();
      await db.query(
        "UPDATE incidents SET status = 'RESOLVED', acknowledged_at = CURRENT_TIMESTAMP, resolved_at = CURRENT_TIMESTAMP WHERE id = $1", [job.incident_id]);
      let sends = 0;
      consumer = await startNotificationConsumer({ send: async () => { sends += 1; return 'resolved-provider'; } });
      await publishNotifications(publisher.publish, config.queue);
      await waitFor(async () => (await jobState(job.id)).status === 'cancelled');
      await waitFor(async () => (await db.query(
        "SELECT 1 FROM notification_jobs WHERE incident_id = $1 AND kind = 'resolved' AND status = 'sent'", [job.incident_id])).rowCount === 1);
      await waitFor(async () => (await deadCount()) === 1);
      await stopConsumer();
      assert.equal(sends, 1);
      const dead = await publisher.channel.get(config.deadQueue, { noAck: true });
      assert.match(JSON.parse(dead.content).reason, /Malformed/);
    });

    await context.test('concurrent relay batches are disjoint and consumer prefetch bounds parallel sends', async () => {
      const jobs = [];
      for (let index = 0; index < 12; index += 1) jobs.push(await createJob());
      const counts = await Promise.all([
        publishNotifications(publisher.publish, config.queue, 5),
        publishNotifications(publisher.publish, config.queue, 5),
      ]);
      assert.equal(counts[0] + counts[1], 10);
      assert.equal(await publishNotifications(publisher.publish, config.queue), 2);
      assert.equal((await publisher.channel.checkQueue(config.queue)).messageCount, 12);
      let active = 0;
      let maxActive = 0;
      let sends = 0;
      consumer = await startNotificationConsumer({ send: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        sends += 1;
        await delay(30);
        active -= 1;
        return 'parallel-provider';
      } });
      await waitFor(async () => (await db.query(
        "SELECT COUNT(*)::int AS count FROM notification_jobs WHERE id = ANY($1::bigint[]) AND status = 'sent'",
        [jobs.map((job) => job.id)])).rows[0].count === 12);
      await stopConsumer();
      assert.equal(sends, 12);
      assert.equal(maxActive, 2);
    });

    await context.test('separate operations and email worker processes complete preview delivery', async () => {
      const job = await createJob();
      const workers = [];
      try {
        for (const script of ['src/workers/operations.worker.js', 'src/workers/notification.worker.js']) {
          const child = spawn(process.execPath, ['--env-file=.env', script], {
            cwd: new URL('../', import.meta.url),
            env: { ...process.env, NOTIFICATION_MODE: 'preview' },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          workers.push(child);
          child.stdout.resume();
          child.stderr.resume();
        }
        await waitFor(async () => {
          for (const child of workers) assert.equal(child.exitCode, null, 'Worker must remain running');
          return (await jobState(job.id)).status === 'preview';
        });
      } finally {
        for (const child of workers) {
          if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => {
            const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
            child.once('exit', () => { clearTimeout(timer); resolve(); });
            child.kill('SIGTERM');
          });
        }
      }
    });
  } finally {
    await consumer?.close();
    if (publisher) {
      if (publisher.isOpen) {
        await publisher.channel.deleteQueue(publisher.config.queue);
        await publisher.channel.deleteQueue(publisher.config.deadQueue);
      }
      await publisher.close();
    }
    if (pool) await pool.end();
    if (created) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
});
