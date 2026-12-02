import redis from '../config/redis.js';

const maxAttempts = 5;
const windowSeconds = 60;
const countAttempt = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
  end
  return {count, redis.call('TTL', KEYS[1])}
`;

export default async function loginRateLimit(request, response, next) {
  response.set('Cache-Control', 'no-store');

  try {
    const [attempts, secondsLeft] = await redis.eval(countAttempt, {
      keys: [`${process.env.REDIS_KEY_PREFIX || 'opsforge'}:login:${request.ip}`],
      arguments: [String(windowSeconds)],
    });

    if (attempts > maxAttempts) {
      response.set('Retry-After', String(Math.max(1, secondsLeft)));
      return response.status(429).json({ error: 'Too many login attempts. Try again shortly.' });
    }

    return next();
  } catch (error) {
    console.error('Login rate limiter failed:', error.message);
    return response.status(503).json({ error: 'Login is temporarily unavailable. Please try again.' });
  }
}
