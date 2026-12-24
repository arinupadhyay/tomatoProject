import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// Resolve backend/.env reliably even when launched from the monorepo root.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envFilePath = path.resolve(__dirname, '../../.env');
const dotenvResult = dotenv.config({ path: envFilePath });

/**
 * Parses TRUST_PROXY safely without blindly trusting all forwarded headers (never returns `true`).
 * Supports: 'false'/'0' (disabled), positive integer hop count (e.g. '1'),
 * named presets ('loopback', 'linklocal', 'uniquelocal'), or comma-separated IPs/CIDRs.
 */
function parseTrustProxy(rawValue) {
  const val = rawValue?.trim();
  if (!val || val === 'false' || val === '0') {
    return false;
  }
  if (/^\d+$/.test(val)) {
    const hops = Number.parseInt(val, 10);
    return hops > 0 ? hops : false;
  }
  if (val === 'true') {
    console.warn('[Env] TRUST_PROXY=true is unsafe (allows IP spoofing); falling back to 1 hop.');
    return 1;
  }
  if (val.includes(',')) {
    return val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return val;
}

/**
 * Centralised, validated application configuration.
 * Never log or expose secret values such as mongoUri or mysqlUrl.
 */
export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number.parseInt(process.env.PORT || '5000', 10),
  clientUrl: process.env.CLIENT_URL || 'http://localhost:5173',
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  mongoUri: process.env.MONGODB_URI?.trim() || '',
  mysqlUrl: process.env.DATABASE_URL?.trim() || '',
  redisUrl: process.env.REDIS_URL?.trim() || '',
  jwtAccessSecret: process.env.JWT_ACCESS_SECRET?.trim() || '',
  jwtRefreshSecret: process.env.JWT_REFRESH_SECRET?.trim() || '',
  jwtAccessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN?.trim() || '15m',
  jwtRefreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN?.trim() || '7d',
};

export const isProduction = env.nodeEnv === 'production';

/**
 * Logs safe diagnostics showing whether backend/.env loaded and whether each
 * required environment variable is present, without printing any values.
 */
export function logEnvStatus() {
  if (dotenvResult.error) {
    console.warn(`[Env] Could not load backend/.env (${dotenvResult.error.code || dotenvResult.error.name}).`);
  } else {
    console.log('[Env] Loaded backend/.env successfully.');
  }

  console.log(
    `[Env] Variables present — NODE_ENV: ${Boolean(process.env.NODE_ENV?.trim())}, PORT: ${Boolean(process.env.PORT?.trim())}, CLIENT_URL: ${Boolean(process.env.CLIENT_URL?.trim())}, MONGODB_URI: ${Boolean(env.mongoUri)}, DATABASE_URL: ${Boolean(env.mysqlUrl)}, REDIS_URL: ${Boolean(env.redisUrl)}, JWT_ACCESS_SECRET: ${Boolean(env.jwtAccessSecret)}, JWT_REFRESH_SECRET: ${Boolean(env.jwtRefreshSecret)}`,
  );
}
