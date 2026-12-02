import { createClient } from 'redis';

if (!process.env.REDIS_URL) {
  throw new Error('REDIS_URL is missing. Set it in backend/.env.');
}

const redis = createClient({
  url: process.env.REDIS_URL,
  socket: {
    connectTimeout: 3000,
    reconnectStrategy: (retries) => retries >= 10
      ? new Error('Redis reconnection limit reached. Restart after Redis recovers.')
      : Math.min(100 * 2 ** retries, 3000),
  },
  disableOfflineQueue: true,
});

redis.on('error', (error) => {
  console.error('Redis connection error:', error.message);
});

export default redis;
