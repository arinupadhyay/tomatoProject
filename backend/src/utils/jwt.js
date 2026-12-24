import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AppError } from './AppError.js';

/**
 * Converts a duration string (e.g. '15m', '7d', '3600s') or number into seconds.
 */
export function parseDurationToSeconds(value, fallbackSeconds = 900) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }

  if (typeof value !== 'string') {
    return fallbackSeconds;
  }

  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }

  const match = trimmed.match(/^(\d+)([smhd])$/i);
  if (!match) {
    return fallbackSeconds;
  }

  const amount = Number.parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers = { s: 1, m: 60, h: 3600, d: 86400 };
  return amount * multipliers[unit];
}

function getRequiredSecret(secretValue, envVarName) {
  if (!secretValue) {
    throw new AppError(`Server authentication configuration is incomplete (${envVarName} missing).`, 500, 'AUTH_CONFIG_ERROR');
  }
  return secretValue;
}

/**
 * Signs a short-lived JWT access token carrying userId, roles, activeRole, and sessionId.
 */
export function signAccessToken({ userId, roles, activeRole, sessionId }) {
  const secret = getRequiredSecret(env.jwtAccessSecret, 'JWT_ACCESS_SECRET');
  const jti = crypto.randomUUID();
  const expiresInSeconds = parseDurationToSeconds(env.jwtAccessExpiresIn, 900);

  const token = jwt.sign(
    {
      sub: userId,
      roles,
      activeRole,
      sid: sessionId,
      type: 'access',
    },
    secret,
    {
      expiresIn: expiresInSeconds,
      jwtid: jti,
      issuer: 'tomato-live',
    },
  );

  return { token, jti, expiresInSeconds };
}

/**
 * Signs a refresh token bound to a token family (sessionId) and unique jti.
 */
export function signRefreshToken({ userId, familyId }) {
  const secret = getRequiredSecret(env.jwtRefreshSecret, 'JWT_REFRESH_SECRET');
  const jti = crypto.randomUUID();
  const expiresInSeconds = parseDurationToSeconds(env.jwtRefreshExpiresIn, 7 * 86400);

  const token = jwt.sign(
    {
      sub: userId,
      fid: familyId,
      type: 'refresh',
    },
    secret,
    {
      expiresIn: expiresInSeconds,
      jwtid: jti,
      issuer: 'tomato-live',
    },
  );

  return { token, jti, expiresInSeconds };
}

/**
 * Verifies an access token and validates its expected token type.
 */
export function verifyAccessToken(token) {
  const secret = getRequiredSecret(env.jwtAccessSecret, 'JWT_ACCESS_SECRET');
  const payload = jwt.verify(token, secret, { issuer: 'tomato-live' });

  if (payload?.type !== 'access' || !payload?.sub || !payload?.jti || !payload?.sid) {
    throw new AppError('Invalid access token claims.', 401, 'INVALID_TOKEN');
  }

  return payload;
}

/**
 * Verifies a refresh token and validates its expected token type and family claim.
 */
export function verifyRefreshToken(token) {
  const secret = getRequiredSecret(env.jwtRefreshSecret, 'JWT_REFRESH_SECRET');
  const payload = jwt.verify(token, secret, { issuer: 'tomato-live' });

  if (payload?.type !== 'refresh' || !payload?.sub || !payload?.jti || !payload?.fid) {
    throw new AppError('Invalid refresh token claims.', 401, 'INVALID_TOKEN');
  }

  return payload;
}
