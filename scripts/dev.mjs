import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const root = fileURLToPath(new URL('../', import.meta.url));
const backendPort = process.env.BACKEND_PORT || '4001';
const frontendPort = process.env.FRONTEND_PORT || '3000';
const children = [];
let stopping = false;

async function requireFreePort(port) {
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error(`Port ${port} is in use. Stop the existing OpsForge process or set BACKEND_PORT/FRONTEND_PORT.`)));
    server.listen(Number(port), '127.0.0.1', () => server.close(resolve));
  });
}

function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
  const timer = setTimeout(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, 15000);
  timer.unref();
}

function start(name, args, directory, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: `${root}${directory}`,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => process.stdout.write(`[${name}] ${chunk}`));
  }
  child.once('error', (error) => { console.error(`${name}: ${error.message}`); stop(1); });
  child.once('exit', (code, signal) => {
    if (!stopping) {
      console.error(`${name} stopped (${signal || code}). Stopping the other processes.`);
      stop(code || 1);
    }
  });
  return child;
}

process.once('SIGINT', () => stop(0));
process.once('SIGTERM', () => stop(0));

try {
  for (const [name, port] of [['BACKEND_PORT', backendPort], ['FRONTEND_PORT', frontendPort]]) {
    if (!/^[0-9]+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
      throw new Error(`${name} must be a port from 1024 to 65535.`);
    }
  }
  await requireFreePort(backendPort);
  await requireFreePort(frontendPort);
  start('api', ['--env-file=.env', 'src/server.js'], 'backend', { PORT: backendPort });
  const deadline = Date.now() + 15000;
  let ready = false;
  while (!stopping && Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${backendPort}/ready`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) { ready = true; break; }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!stopping && !ready) throw new Error('API not ready. Check PostgreSQL, Redis, .env, and npm run db:setup.');
  if (!stopping) {
    start('operations', ['--env-file=.env', 'src/workers/operations.worker.js'], 'backend');
    start('emails', ['--env-file=.env', 'src/workers/notification.worker.js'], 'backend');
    if (process.argv.includes('--kafka')) start('alerts', ['--env-file=.env', 'src/workers/alert.worker.js'], 'backend');
    start('frontend', ['node_modules/next/dist/bin/next', 'dev', '--hostname', '127.0.0.1', '--port', frontendPort],
      'frontend', { BACKEND_URL: `http://127.0.0.1:${backendPort}` });
    console.log(`Open http://localhost:${frontendPort}. Ctrl+C stops all project processes.`);
  }
} catch (error) {
  console.error(error.message);
  stop(1);
}
