import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { createClient } from 'redis';

async function waitFor(check, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for condition');
}

test('complete incident workflow, permissions, SLA and notification reliability', { timeout: 90000 }, async () => {
  const schema = 'opsforge_test_' + randomUUID().replaceAll('-', '');
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  const redis = createClient({ url: process.env.REDIS_URL });
  let server;
  let worker;
  let sharedPool;
  let kafkaAdmin;
  let kafkaProducer;
  let created = false;
  await db.connect();
  try {
    await db.query(`CREATE SCHEMA ${schema}`);
    created = true;
    await db.query(`SET search_path TO ${schema}`);
    const sql = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
    await db.query(sql);
    await db.query(sql);
    process.env.PGOPTIONS = `-c search_path=${schema}`;
    process.env.NOTIFICATION_MODE = 'preview';
    process.env.REDIS_KEY_PREFIX = schema;
    process.env.KAFKA_ALERT_TOPIC = schema;
    process.env.KAFKA_CONSUMER_GROUP = schema;
    await redis.connect();
    server = spawn(process.execPath, ['--env-file=.env', 'src/server.js'], {
      env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    server.stdout.on('data', (chunk) => { output += chunk; });
    server.stderr.on('data', (chunk) => { output += chunk; });
    await waitFor(() => {
      if (server.exitCode !== null) throw new Error(output);
      return /OpsForge API:/.test(output);
    });
    const address = /OpsForge API: http:\/\/localhost:(\d+)/.exec(output);
    const base = `http://127.0.0.1:${address[1]}`;
    let token;
    const call = async (path, expected, method = 'GET', body) => {
      const response = await fetch(base + path, {
        method, headers: { ...(token && { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      const data = response.status === 204 ? null : await response.json();
      assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}`);
      return data;
    };
    const page = await fetch(base);
    assert.match(await page.text(), /SLA policy/);
    const ready = await call('/ready', 200);
    assert.deepEqual(ready.dependencies, { postgres: 'ok', redis: 'ok' });
    assert.equal(page.headers.get('x-powered-by'), null);
    assert.match(page.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
    await call('/unknown-api-path', 404);
    await call('/incidents', 401);
    const credentials = { email: 'operator@example.com', password: randomUUID() };
    const registered = await call('/auth/register', 201, 'POST', { ...credentials, name: 'Operator' });
    token = (await call('/auth/login', 200, 'POST', credentials)).token;
    await call('/operations/policies/SEV-1', 403, 'PUT', {});
    await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [registered.user.id]);
    const other = (await db.query(
      "INSERT INTO users (name, email, password_hash) VALUES ('Responder', 'responder@example.com', 'unused') RETURNING id")).rows[0];
    const { team } = await call('/teams', 201, 'POST', { name: 'Payments' });
    await call(`/teams/${team.id}/members`, 204, 'POST', { user_id: other.id, escalation: true });
    const { service } = await call('/services', 201, 'POST', { name: 'payments' });
    await call(`/services/${service.id}/ownership`, 200, 'PATCH', { team_id: team.id, on_call_id: other.id });
    await call('/operations/policies/SEV-1', 204, 'PUT', {
      acknowledge_seconds: 10, resolve_seconds: 30, escalation_seconds: 10,
    });
    const input = { service_id: service.id, title: 'Checkout unavailable', severity: 'SEV-1' };
    const { incident } = await call('/incidents', 201, 'POST', input);
    assert.equal(incident.assigned_to, other.id);
    assert.equal(incident.escalation_seconds, 10);
    await call('/operations/policies/SEV-1', 204, 'PUT', {
      acknowledge_seconds: 10, resolve_seconds: 30, escalation_seconds: 20,
    });
    await call(`/incidents/${incident.id}/resolve`, 409, 'PATCH');
    const { checkDeadlines, deliverOne } = await import('../src/operations.js');
    const { createIncident, readIncident } = await import('../src/incidents.js');
    sharedPool = (await import('../src/config/db.js')).default;
    await db.query("UPDATE incidents SET acknowledge_by = CURRENT_TIMESTAMP - INTERVAL '1 second', next_escalation_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE id = $1", [incident.id]);
    await Promise.all([checkDeadlines(), checkDeadlines()]);
    const escalated = await call(`/incidents/${incident.id}`, 200);
    assert.equal(escalated.incident.escalation_level, 1);
    assert.equal(new Date(escalated.incident.next_escalation_at) - new Date(escalated.incident.escalated_at), 10000);
    assert.ok(escalated.incident.acknowledgement_breached_at);
    assert.equal(escalated.events.filter((event) => event.event_type === 'escalated').length, 1);
    await call(`/incidents/${incident.id}/acknowledge`, 200, 'PATCH');
    while (await deliverOne()) {}
    const after = await call(`/incidents/${incident.id}`, 200);
    assert.equal(after.notifications.find((job) => job.kind === 'acknowledgement_escalation').status, 'cancelled');
    assert.equal(after.notifications.find((job) => job.kind === 'created').status, 'preview');
    await call(`/incidents/${incident.id}/assign`, 200, 'PATCH', { user_id: registered.user.id });
    await db.query("UPDATE incidents SET resolve_by = CURRENT_TIMESTAMP - INTERVAL '1 second', next_escalation_at = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE id = $1", [incident.id]);
    await checkDeadlines();
    const breached = await call(`/incidents/${incident.id}`, 200);
    assert.ok(breached.incident.resolution_breached_at);
    await call(`/incidents/${incident.id}/resolve`, 200, 'PATCH');
    await call(`/incidents/${incident.id}/postmortem`, 200, 'PUT', { postmortem: 'Root cause: failed deployment. Prevention: canary release.' });
    while (await deliverOne()) {}
    const finished = await call(`/incidents/${incident.id}`, 200);
    assert.ok(finished.events.some((event) => event.event_type === 'postmortem_updated'));
    assert.ok(finished.events.some((event) => event.actor_id === registered.user.id));
    assert.equal(finished.notifications.find((job) => job.kind === 'resolved').status, 'preview');
    const alertId = randomUUID();
    await createIncident(readIncident(input), registered.user.id, alertId);
    assert.equal(await createIncident(readIncident(input), registered.user.id, alertId), undefined);
    const duplicateIncident = (await db.query('SELECT * FROM incidents WHERE alert_id = $1', [alertId])).rows[0];
    await call(`/incidents/${duplicateIncident.id}/assign`, 200, 'PATCH', { user_id: registered.user.id });
    await deliverOne();
    assert.equal((await db.query(
      "SELECT status FROM notification_jobs WHERE incident_id = $1 AND kind = 'created'",
      [duplicateIncident.id])).rows[0].status, 'cancelled');
    process.env.NOTIFICATION_MODE = 'resend';
    await deliverOne(async () => { throw new Error('Simulated provider outage'); });
    let job = (await db.query("SELECT * FROM notification_jobs WHERE status = 'pending' AND attempts = 1")).rows[0];
    assert.ok(job);
    for (let attempt = 1; attempt < 5; attempt += 1) {
      await db.query('UPDATE notification_jobs SET available_at = CURRENT_TIMESTAMP WHERE id = $1', [job.id]);
      await deliverOne(async () => { throw new Error('Simulated provider outage'); });
    }
    job = (await db.query('SELECT * FROM notification_jobs WHERE id = $1', [job.id])).rows[0];
    assert.equal(job.status, 'failed');
    await call(`/operations/notifications/${job.id}/retry`, 204, 'POST');
    let received;
    await deliverOne(async (payload, key) => { received = { payload, key }; return 'mock-provider-id'; });
    assert.equal(received.key, `opsforge/${job.dedup_key}`);
    assert.deepEqual(received.payload, job.delivery_payload);
    assert.equal((await db.query('SELECT status FROM notification_jobs WHERE id = $1', [job.id])).rows[0].status, 'sent');

    const slowIncident = await createIncident(readIncident(input), registered.user.id);
    let entered;
    let release;
    const started = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const delivery = deliverOne(async () => { entered(); await gate; return 'slow-provider'; });
    try {
      await started;
      assert.equal(await deliverOne(), false);
      await db.query("SET lock_timeout = '1s'");
      await call(`/incidents/${slowIncident.id}/acknowledge`, 200, 'PATCH');
      const savedPayload = (await db.query(
        'SELECT delivery_payload FROM notification_jobs WHERE incident_id = $1', [slowIncident.id])).rows[0].delivery_payload;
      assert.ok(savedPayload);
      await db.query("UPDATE notification_jobs SET lease_until = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE incident_id = $1", [slowIncident.id]);
      await deliverOne(async (payload) => {
        assert.deepEqual(payload, savedPayload);
        return 'recovered-provider';
      });
    } finally {
      release();
      await delivery;
      await db.query("SET lock_timeout = '0'");
    }
    assert.equal((await db.query('SELECT provider_id FROM notification_jobs WHERE incident_id = $1',
      [slowIncident.id])).rows[0].provider_id, 'recovered-provider');

    const late = await createIncident(readIncident(input), registered.user.id);
    await db.query("UPDATE incidents SET acknowledge_by = CURRENT_TIMESTAMP - INTERVAL '1 second', resolve_by = CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE id = $1", [late.id]);
    await call(`/incidents/${late.id}/acknowledge`, 200, 'PATCH');
    await call(`/incidents/${late.id}/resolve`, 200, 'PATCH');
    await checkDeadlines();
    const lateDetails = await call(`/incidents/${late.id}`, 200);
    assert.ok(lateDetails.incident.acknowledgement_breached_at);
    assert.ok(lateDetails.incident.resolution_breached_at);
    assert.equal(lateDetails.events.filter((event) => event.event_type === 'acknowledgement_sla_breached').length, 1);
    assert.equal(lateDetails.events.filter((event) => event.event_type === 'resolution_sla_breached').length, 1);
    process.env.NOTIFICATION_MODE = 'preview';
    await call(`/teams/users/${other.id}/role`, 200, 'PATCH', { role: 'viewer' });
    await db.query("UPDATE users SET role = 'viewer' WHERE id = $1", [registered.user.id]);
    await call('/incidents', 200);
    await call('/incidents', 403, 'POST', input);
    await call('/services', 403, 'POST', { name: 'blocked' });
    await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [registered.user.id]);
    if (process.env.TEST_KAFKA === '1') {
      const { Kafka } = await import('kafkajs');
      const kafka = new Kafka({ clientId: schema, brokers: process.env.KAFKA_BROKERS.split(',') });
      kafkaAdmin = kafka.admin();
      await kafkaAdmin.connect();
      worker = spawn(process.execPath, ['--env-file=.env', 'src/workers/alert.worker.js'], {
        env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let workerOutput = '';
      worker.stdout.on('data', (chunk) => { workerOutput += chunk; });
      worker.stderr.on('data', (chunk) => { workerOutput += chunk; });
      await waitFor(() => {
        if (worker.exitCode !== null) throw new Error(workerOutput);
        return workerOutput.includes('Alert worker listening');
      });
      const alert = { ...input, alert_id: randomUUID() };
      await call('/alerts', 202, 'POST', alert);
      await call('/alerts', 202, 'POST', alert);
      await waitFor(async () => (await db.query('SELECT 1 FROM incidents WHERE alert_id = $1', [alert.alert_id])).rowCount === 1);
      kafkaProducer = kafka.producer();
      await kafkaProducer.connect();
      await kafkaProducer.send({ topic: schema, messages: [{ value: 'malformed' }] });
      await waitFor(async () => (await db.query('SELECT 1 FROM dead_letters')).rowCount === 1);
      assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM incidents WHERE alert_id = $1', [alert.alert_id])).rows[0].count, 1);
    }
    await db.query(
      `INSERT INTO incidents (service_id, title, severity, created_by)
       SELECT $1, 'Archive incident ' || series, 'SEV-3', $2 FROM generate_series(1, 110) series`,
      [service.id, registered.user.id]);
    await call('/incidents?limit=0', 400);
    await call('/incidents?before=bad', 400);
    await call('/incidents?status=bad', 400);
    await call('/incidents?q=%25', 200);
    const pageIds = new Set();
    let before = '';
    do {
      const result = await call(`/incidents?limit=20${before ? '&before=' + before : ''}`, 200);
      assert.ok(result.incidents.length <= 20);
      for (const row of result.incidents) {
        assert.ok(!pageIds.has(row.id), 'Pagination must not repeat incidents');
        pageIds.add(row.id);
      }
      before = result.next_cursor;
    } while (before);
    assert.equal(pageIds.size, (await db.query('SELECT COUNT(*)::int AS count FROM incidents')).rows[0].count);
    const historical = await call('/incidents?q=Checkout%20unavailable&status=RESOLVED', 200);
    assert.ok(historical.incidents.some((row) => row.id === incident.id), 'Search must reach incidents older than the first 100');
    const literal = await call('/incidents?q=%25', 200);
    assert.equal(literal.incidents.length, 0, 'Search treats wildcard characters as literal input');
    await call('/auth/logout', 204, 'POST');
    await call('/auth/me', 401);
  } finally {
    for (const child of [worker, server]) {
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          child.kill('SIGTERM');
        });
      }
    }
    if (kafkaProducer) await kafkaProducer.disconnect();
    if (kafkaAdmin) {
      await kafkaAdmin.deleteTopics({ topics: [schema] });
      await kafkaAdmin.disconnect();
    }
    if (sharedPool) await sharedPool.end();
    if (redis.isOpen) {
      await redis.del(`${schema}:login:127.0.0.1`);
      await redis.quit();
    }
    if (created) await db.query(`DROP SCHEMA ${schema} CASCADE`);
    await db.end();
  }
});
