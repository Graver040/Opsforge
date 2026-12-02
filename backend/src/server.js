import express from 'express';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import pool from './config/db.js';
import redis from './config/redis.js';
import authRoutes from './routes/auth.routes.js';
import serviceRoutes from './routes/service.routes.js';
import incidentRoutes from './routes/incident.routes.js';
import alertRoutes from './routes/alert.routes.js';
import teamRoutes from './routes/team.routes.js';
import operationsRoutes from './routes/operations.routes.js';
import { producer } from './config/kafka.js';

const app = express();
const port = Number(process.env.PORT ?? 4001);

app.disable('x-powered-by');
app.use((request, response, next) => {
  request.id = randomUUID();
  response.set('X-Request-ID', request.id);
  response.set('X-Content-Type-Options', 'nosniff');
  response.set('Referrer-Policy', 'same-origin');
  const started = performance.now();
  const path = request.path;
  response.once('finish', () => {
    if (process.env.REQUEST_LOGGING !== 'false') console.log(JSON.stringify({
      request_id: request.id,
      method: request.method,
      path,
      status: response.statusCode,
      duration_ms: Math.round(performance.now() - started),
    }));
  });
  next();
});
app.use(express.json({ limit: '100kb' }));
app.use('/auth', authRoutes);
app.use('/services', serviceRoutes);
app.use('/incidents', incidentRoutes);
app.use('/alerts', alertRoutes);
app.use('/teams', teamRoutes);
app.use('/operations', operationsRoutes);
app.use(express.static(fileURLToPath(new URL('../public/', import.meta.url))));

app.get('/health', (request, response) => {
  response.json({ status: 'ok', service: 'opsforge-api' });
});

app.get('/ready', async (request, response) => {
  const results = await Promise.allSettled([
    pool.query('SELECT 1'),
    redis.isReady ? redis.ping() : Promise.reject(new Error('Redis unavailable')),
  ]);
  const dependencies = Object.fromEntries(['postgres', 'redis'].map((name, index) =>
    [name, results[index].status === 'fulfilled' ? 'ok' : 'unavailable']));
  const ready = results.every((result) => result.status === 'fulfilled');
  response.set('Cache-Control', 'no-store');
  response.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', dependencies });
});

app.use((request, response) => response.status(404).json({ error: 'Endpoint not found.', request_id: request.id }));

app.use((error, request, response, next) => {
  if (response.headersSent) return next(error);
  if (error.type === 'entity.parse.failed') {
    return response.status(400).json({ error: 'Request body must be valid JSON.' });
  }
  if (error.type === 'entity.too.large') {
    return response.status(413).json({ error: 'Request body is too large.' });
  }
  if (error.code === '23505') return response.status(409).json({ error: 'That record already exists.' });
  if (error.code === '23503') return response.status(400).json({ error: 'Referenced record does not exist.' });
  console.error('Request failed:', request.id, error.message);
  return response.status(500).json({ error: 'Unable to complete the request.', request_id: request.id });
});

async function startServer() {
  try {
    await pool.query('SELECT 1');
    console.log('PostgreSQL connected');

    await redis.connect();
    await redis.ping();
    console.log('Redis connected');

    const server = app.listen(port, '127.0.0.1', () => {
      console.log(`OpsForge API: http://localhost:${server.address().port}`);
    });

    server.on('error', async (error) => {
      console.error('Server failed to start:', error.message);
      if (redis.isOpen) redis.destroy();
      await pool.end();
      process.exitCode = 1;
    });
    const shutdown = () => {
      server.close(async () => {
        await producer.disconnect();
        if (redis.isOpen) redis.destroy();
        await pool.end();
      });
      server.closeIdleConnections();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    console.error('Startup failed:', error.message);
    if (redis.isOpen) redis.destroy();
    await pool.end();
    process.exitCode = 1;
  }
}

startServer();
