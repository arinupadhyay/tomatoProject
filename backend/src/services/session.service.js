import crypto from 'node:crypto';
import { getRedisClient } from '../config/redis.js';
import { AppError } from '../utils/AppError.js';

const KEY_PREFIX = 'auth:';
const sessionKey = (familyId) => `${KEY_PREFIX}session:${familyId}`;
const usedTokenKey = (jti) => `${KEY_PREFIX}rt:used:${jti}`;
const userSessionsKey = (userId) => `${KEY_PREFIX}user:sessions:${userId}`;
const revokedAccessKey = (jti) => `${KEY_PREFIX}at:revoked:${jti}`;

/**
 * Atomic Lua script for refresh-token rotation & reuse detection.
 *
 * Returns { statusCode, activeRole }:
 *   1  -> Success (currentJti matched, moved to used key, session updated to newJti)
 *   0  -> Token reuse detected! Entire family/session deleted and removed from user set.
 *  -1  -> Session not found or expired
 *  -2  -> Token does not belong to this user
 */
const ATOMIC_ROTATE_LUA = `
local sKey = KEYS[1]
local uKey = KEYS[2]
local userSetKey = KEYS[3]

local expectedUserId = ARGV[1]
local presentedJti = ARGV[2]
local newJti = ARGV[3]
local nowIso = ARGV[4]
local newExpiresAtIso = ARGV[5]
local ttlSeconds = tonumber(ARGV[6])
local familyId = ARGV[7]

if redis.call('EXISTS', sKey) == 0 then
  if redis.call('EXISTS', uKey) == 1 then
    return { 0, '' }
  end
  return { -1, '' }
end

local storedUserId = redis.call('HGET', sKey, 'userId')
if storedUserId ~= expectedUserId then
  return { -2, '' }
end

local currentJti = redis.call('HGET', sKey, 'currentJti')
local activeRole = redis.call('HGET', sKey, 'activeRole') or ''

if currentJti == presentedJti then
  redis.call('SET', uKey, familyId, 'EX', ttlSeconds)
  redis.call('HSET', sKey,
    'currentJti', newJti,
    'lastUsedAt', nowIso,
    'expiresAt', newExpiresAtIso
  )
  redis.call('EXPIRE', sKey, ttlSeconds)
  redis.call('EXPIRE', userSetKey, ttlSeconds)
  return { 1, activeRole }
end

-- If presentedJti was already consumed (or is stale for an active family), treat as reuse/compromise
-- and revoke the entire token family immediately.
if redis.call('EXISTS', uKey) == 1 or currentJti ~= presentedJti then
  redis.call('DEL', sKey)
  redis.call('SREM', userSetKey, familyId)
  return { 0, '' }
end

return { -1, '' }
`;

function requireRedis() {
  const client = getRedisClient();
  if (!client || client.status !== 'ready') {
    throw new AppError(
      'Session service is temporarily unavailable.',
      503,
      'SESSION_STORE_UNAVAILABLE',
    );
  }
  return client;
}

/**
 * Creates a new device session and initial refresh token family in Redis.
 */
export async function createSession({
  userId,
  initialJti,
  activeRole,
  ttlSeconds,
  deviceInfo = 'Unknown device',
  ip = 'unknown',
}) {
  const redis = requireRedis();
  const familyId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  const pipeline = redis.pipeline();
  pipeline.hset(sessionKey(familyId), {
    familyId,
    userId,
    activeRole: activeRole || '',
    currentJti: initialJti,
    deviceInfo: String(deviceInfo).slice(0, 200),
    ip: String(ip).slice(0, 64),
    createdAt: nowIso,
    lastUsedAt: nowIso,
    expiresAt: expiresAtIso,
  });
  pipeline.expire(sessionKey(familyId), ttlSeconds);
  pipeline.sadd(userSessionsKey(userId), familyId);
  pipeline.expire(userSessionsKey(userId), ttlSeconds);
  await pipeline.exec();

  return {
    sessionId: familyId,
    createdAt: nowIso,
    expiresAt: expiresAtIso,
  };
}

/**
 * Atomically rotates a refresh token within its token family.
 * Detects concurrent/replayed use of consumed tokens and revokes the entire family.
 */
export async function rotateRefreshSession({ userId, familyId, presentedJti, newJti, ttlSeconds }) {
  const redis = requireRedis();
  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  const [result, activeRole] = await redis.eval(
    ATOMIC_ROTATE_LUA,
    3,
    sessionKey(familyId),
    usedTokenKey(presentedJti),
    userSessionsKey(userId),
    userId,
    presentedJti,
    newJti,
    nowIso,
    expiresAtIso,
    String(ttlSeconds),
    familyId,
  );

  if (result === 1) {
    return { ok: true, activeRole: activeRole || null };
  }

  if (result === 0) {
    throw new AppError(
      'Refresh token reuse detected. Session family has been revoked.',
      401,
      'TOKEN_REUSE_DETECTED',
    );
  }

  throw new AppError('Session is invalid or has expired.', 401, 'SESSION_EXPIRED');
}

/**
 * Updates the stored activeRole for an active session owned by userId.
 */
export async function updateSessionActiveRole(familyId, userId, activeRole) {
  const redis = requireRedis();
  const storedUserId = await redis.hget(sessionKey(familyId), 'userId');
  if (!storedUserId) {
    throw new AppError('Session is invalid or has expired.', 401, 'SESSION_EXPIRED');
  }
  if (storedUserId !== userId) {
    throw new AppError('You do not have permission to update this session.', 403, 'FORBIDDEN');
  }
  await redis.hset(sessionKey(familyId), 'activeRole', activeRole);
}

/**
 * Checks whether a session (familyId) is still active for a user.
 */
export async function isSessionActive(familyId, userId) {
  const client = getRedisClient();
  if (!client || client.status !== 'ready') {
    return false;
  }

  const storedUserId = await client.hget(sessionKey(familyId), 'userId');
  return storedUserId === userId;
}

/**
 * Revokes an access token JTI until its remaining expiration time.
 */
export async function revokeAccessToken(jti, remainingSeconds) {
  const client = getRedisClient();
  if (!client || client.status !== 'ready' || !jti || remainingSeconds <= 0) {
    return;
  }
  await client.set(revokedAccessKey(jti), '1', 'EX', Math.ceil(remainingSeconds));
}

/**
 * Returns true if the given access token JTI was explicitly revoked (e.g., on logout).
 */
export async function isAccessTokenRevoked(jti) {
  const client = getRedisClient();
  if (!client || client.status !== 'ready' || !jti) {
    return false;
  }
  const exists = await client.exists(revokedAccessKey(jti));
  return exists === 1;
}

/**
 * Lists all active sessions for a user and prunes expired session IDs from the set.
 */
export async function listUserSessions(userId, currentSessionId = null) {
  const redis = requireRedis();
  const familyIds = await redis.smembers(userSessionsKey(userId));
  if (familyIds.length === 0) {
    return [];
  }

  const pipeline = redis.pipeline();
  for (const id of familyIds) {
    pipeline.hgetall(sessionKey(id));
  }
  const results = await pipeline.exec();

  const activeSessions = [];
  const staleIds = [];

  familyIds.forEach((id, idx) => {
    const [err, data] = results[idx] || [];
    if (err || !data || !data.familyId || data.userId !== userId) {
      staleIds.push(id);
      return;
    }

    activeSessions.push({
      sessionId: data.familyId,
      deviceInfo: data.deviceInfo || 'Unknown device',
      ip: data.ip || 'unknown',
      createdAt: data.createdAt,
      lastUsedAt: data.lastUsedAt,
      expiresAt: data.expiresAt,
      isCurrent: currentSessionId === data.familyId,
    });
  });

  if (staleIds.length > 0) {
    await redis.srem(userSessionsKey(userId), ...staleIds);
  }

  activeSessions.sort((a, b) => (b.lastUsedAt || '').localeCompare(a.lastUsedAt || ''));
  return activeSessions;
}

/**
 * Revokes a single device session owned by userId.
 */
export async function revokeUserSession(userId, targetSessionId) {
  const redis = requireRedis();
  const storedUserId = await redis.hget(sessionKey(targetSessionId), 'userId');
  if (!storedUserId) {
    await redis.srem(userSessionsKey(userId), targetSessionId);
    return false;
  }

  if (storedUserId !== userId) {
    throw new AppError('You do not have permission to revoke this session.', 403, 'FORBIDDEN');
  }

  const pipeline = redis.pipeline();
  pipeline.del(sessionKey(targetSessionId));
  pipeline.srem(userSessionsKey(userId), targetSessionId);
  await pipeline.exec();
  return true;
}

/**
 * Revokes all sessions for userId except keepSessionId (or all if keepSessionId is null).
 */
export async function revokeOtherUserSessions(userId, keepSessionId = null) {
  const redis = requireRedis();
  const familyIds = await redis.smembers(userSessionsKey(userId));
  const toRevoke = familyIds.filter((id) => id !== keepSessionId);

  if (toRevoke.length === 0) {
    return 0;
  }

  const pipeline = redis.pipeline();
  for (const id of toRevoke) {
    pipeline.del(sessionKey(id));
  }
  pipeline.srem(userSessionsKey(userId), ...toRevoke);
  await pipeline.exec();

  return toRevoke.length;
}
