import { rateLimit } from 'express-rate-limit';
import { env } from '../config/env.js';
import { getRedisClient } from '../config/redis.js';

const INCR_WITH_EXPIRE_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
end
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
  pttl = tonumber(ARGV[1])
end
return { current, pttl }
`;

/**
 * Lightweight Redis-backed store for express-rate-limit so limits are shared
 * across multiple backend instances when Redis is connected, with an automatic
 * in-memory fallback if Redis is temporarily unavailable.
 */
function createDistributedStore(prefix, windowMs) {
  const memoryHits = new Map();

  function memoryIncrement(key) {
    const now = Date.now();
    const existing = memoryHits.get(key);
    if (!existing || existing.resetAt <= now) {
      const resetAt = now + windowMs;
      memoryHits.set(key, { count: 1, resetAt });
      return { totalHits: 1, resetTime: new Date(resetAt) };
    }
    existing.count += 1;
    return { totalHits: existing.count, resetTime: new Date(existing.resetAt) };
  }

  return {
    localKeys: false,
    prefix,
    async increment(key) {
      const client = getRedisClient();
      if (!client || client.status !== 'ready') {
        return memoryIncrement(key);
      }

      try {
        const redisKey = `${prefix}${key}`;
        const [totalHits, pttl] = await client.eval(INCR_WITH_EXPIRE_LUA, 1, redisKey, String(windowMs));
        return {
          totalHits: Number(totalHits),
          resetTime: new Date(Date.now() + Math.max(0, Number(pttl))),
        };
      } catch {
        return memoryIncrement(key);
      }
    },
    async decrement(key) {
      const client = getRedisClient();
      if (!client || client.status !== 'ready') {
        const existing = memoryHits.get(key);
        if (existing && existing.count > 0) existing.count -= 1;
        return;
      }
      await client.decr(`${prefix}${key}`).catch(() => {});
    },
    async resetKey(key) {
      memoryHits.delete(key);
      const client = getRedisClient();
      if (client && client.status === 'ready') {
        await client.del(`${prefix}${key}`).catch(() => {});
      }
    },
  };
}

function buildRateLimitResponse(message) {
  return {
    status: 'error',
    code: 'RATE_LIMITED',
    message,
  };
}

/**
 * General API rate limiter: API_RATE_LIMIT_PER_MIN requests per minute per IP.
 */
export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => env.apiRateLimitPerMin,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  store: createDistributedStore('rl:api:', 60 * 1000),
  message: buildRateLimitResponse('Too many requests. Please try again shortly.'),
});

/**
 * Strict auth rate limiter for login, registration, and refresh endpoints
 * (20 requests per 15 minutes per IP) to mitigate brute-force attacks. Not a setting on purpose:
 * raising the general limit for a load test must not weaken it.
 */
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  store: createDistributedStore('rl:auth:', 15 * 60 * 1000),
  message: buildRateLimitResponse('Too many authentication attempts. Please try again later.'),
});

/**
 * Support questions, per signed-in customer rather than per IP, because each one can cost an AI
 * request. Must run after authenticate.
 */
export const supportRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: () => env.supportRateLimitPerMin,
  keyGenerator: (req) => req.auth.userId,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  store: createDistributedStore('rl:support:', 60 * 1000),
  message: buildRateLimitResponse('Too many support questions. Please try again in a minute.'),
});
