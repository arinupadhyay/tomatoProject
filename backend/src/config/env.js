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

function parsePositiveInt(rawValue, fallback) {
  const val = rawValue?.trim();
  if (!val || !/^\d+$/.test(val)) {
    return fallback;
  }
  const parsed = Number.parseInt(val, 10);
  return parsed > 0 ? parsed : fallback;
}

function parseBoundedInt(rawValue, fallback, { min, max, name }) {
  const val = rawValue?.trim();
  if (!val) {
    return fallback;
  }
  if (!/^-?\d+$/.test(val)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  const parsed = Number.parseInt(val, 10);
  if (parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max} (received ${parsed}).`);
  }
  return parsed;
}

const ALLOWED_ROUTING_PROVIDERS = new Set(['mock_routing', 'google_routes']);

function parseRoutingProvider(rawValue, nodeEnv) {
  const val = rawValue?.trim();
  if (!val) {
    if (nodeEnv === 'production') {
      throw new Error(
        'ROUTING_PROVIDER must be explicitly configured in production (NODE_ENV=production).',
      );
    }
    return 'mock_routing';
  }
  if (!ALLOWED_ROUTING_PROVIDERS.has(val)) {
    throw new Error(
      `Invalid ROUTING_PROVIDER "${val}". Allowed values: ${[...ALLOWED_ROUTING_PROVIDERS].join(', ')}.`,
    );
  }
  return val;
}

const ALLOWED_AI_SUPPORT_PROVIDERS = new Set(['none', 'anthropic']);

function parseAiSupportProvider(rawValue) {
  const val = rawValue?.trim() || 'none';
  if (!ALLOWED_AI_SUPPORT_PROVIDERS.has(val)) {
    throw new Error(
      `Invalid AI_SUPPORT_PROVIDER "${val}". Allowed values: ${[...ALLOWED_AI_SUPPORT_PROVIDERS].join(', ')}.`,
    );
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
  paymentProvider: process.env.PAYMENT_PROVIDER?.trim() || 'mock_gateway',
  paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET?.trim() || '',
  paymentWebhookToleranceSec: parseBoundedInt(process.env.PAYMENT_WEBHOOK_TOLERANCE_SEC, 300, {
    min: 1,
    max: 3600,
    name: 'PAYMENT_WEBHOOK_TOLERANCE_SEC',
  }),
  // Anything other than exactly 'true' keeps evaluation mode off.
  evalModeEnabled: process.env.EVAL_MODE_ENABLED?.trim() === 'true',
  evalSecret: process.env.EVAL_SECRET?.trim() || '',
  refundWorkerEnabled: process.env.REFUND_WORKER_ENABLED
    ? process.env.REFUND_WORKER_ENABLED.trim().toLowerCase() !== 'false'
    : true,
  refundWorkerIntervalMs: parsePositiveInt(process.env.REFUND_WORKER_INTERVAL_MS, 5000),
  refundWorkerBatchSize: parsePositiveInt(process.env.REFUND_WORKER_BATCH_SIZE, 10),
  routingWorkerEnabled: process.env.ROUTING_WORKER_ENABLED
    ? process.env.ROUTING_WORKER_ENABLED.trim().toLowerCase() !== 'false'
    : true,
  googleMapsApiKey: process.env.GOOGLE_MAPS_API_KEY?.trim() || '',
  routingProvider: parseRoutingProvider(
    process.env.ROUTING_PROVIDER,
    process.env.NODE_ENV || 'development',
  ),
  routingAttemptTimeoutMs: parseBoundedInt(process.env.ROUTING_ATTEMPT_TIMEOUT_MS, 2500, {
    min: 500,
    max: 15000,
    name: 'ROUTING_ATTEMPT_TIMEOUT_MS',
  }),
  routingMaxInAttemptRetries: parseBoundedInt(process.env.ROUTING_MAX_IN_ATTEMPT_RETRIES, 1, {
    min: 0,
    max: 3,
    name: 'ROUTING_MAX_IN_ATTEMPT_RETRIES',
  }),
  routingTrafficCacheTtlSec: parseBoundedInt(process.env.ROUTING_TRAFFIC_CACHE_TTL_SEC, 180, {
    min: 30,
    max: 3600,
    name: 'ROUTING_TRAFFIC_CACHE_TTL_SEC',
  }),
  routingStaticCacheTtlSec: parseBoundedInt(process.env.ROUTING_STATIC_CACHE_TTL_SEC, 1800, {
    min: 60,
    max: 86400,
    name: 'ROUTING_STATIC_CACHE_TTL_SEC',
  }),
  etaDispatchAllowanceSec: parseBoundedInt(process.env.ETA_DISPATCH_ALLOWANCE_SEC, 300, {
    min: 0,
    max: 3600,
    name: 'ETA_DISPATCH_ALLOWANCE_SEC',
  }),
  etaPickupBufferSec: parseBoundedInt(process.env.ETA_PICKUP_BUFFER_SEC, 120, {
    min: 0,
    max: 1800,
    name: 'ETA_PICKUP_BUFFER_SEC',
  }),
  etaMinRecalcIntervalSec: parseBoundedInt(process.env.ETA_MIN_RECALC_INTERVAL_SEC, 60, {
    min: 10,
    max: 1800,
    name: 'ETA_MIN_RECALC_INTERVAL_SEC',
  }),
  routingJobPollIntervalMs: parseBoundedInt(process.env.ROUTING_JOB_POLL_INTERVAL_MS, 3000, {
    min: 500,
    max: 60000,
    name: 'ROUTING_JOB_POLL_INTERVAL_MS',
  }),
  routingJobBatchSize: parseBoundedInt(process.env.ROUTING_JOB_BATCH_SIZE, 10, {
    min: 1,
    max: 50,
    name: 'ROUTING_JOB_BATCH_SIZE',
  }),
  routingJobLeaseMs: parseBoundedInt(process.env.ROUTING_JOB_LEASE_MS, 30000, {
    min: 5000,
    max: 300000,
    name: 'ROUTING_JOB_LEASE_MS',
  }),
  riderLocationTtlSec: parseBoundedInt(process.env.RIDER_LOCATION_TTL_SEC, 60, {
    min: 10,
    max: 600,
    name: 'RIDER_LOCATION_TTL_SEC',
  }),
  dispatchWorkerEnabled: process.env.DISPATCH_WORKER_ENABLED
    ? process.env.DISPATCH_WORKER_ENABLED.trim().toLowerCase() !== 'false'
    : true,
  dispatchInitialRadiusM: parseBoundedInt(process.env.DISPATCH_INITIAL_RADIUS_M, 3000, {
    min: 100,
    max: 50000,
    name: 'DISPATCH_INITIAL_RADIUS_M',
  }),
  dispatchMaxRadiusM: parseBoundedInt(process.env.DISPATCH_MAX_RADIUS_M, 10000, {
    min: 100,
    max: 50000,
    name: 'DISPATCH_MAX_RADIUS_M',
  }),
  dispatchRadiusStepM: parseBoundedInt(process.env.DISPATCH_RADIUS_STEP_M, 2000, {
    min: 100,
    max: 50000,
    name: 'DISPATCH_RADIUS_STEP_M',
  }),
  dispatchOfferTimeoutSec: parseBoundedInt(process.env.DISPATCH_OFFER_TIMEOUT_SEC, 30, {
    min: 5,
    max: 600,
    name: 'DISPATCH_OFFER_TIMEOUT_SEC',
  }),
  dispatchPollIntervalMs: parseBoundedInt(process.env.DISPATCH_POLL_INTERVAL_MS, 2000, {
    min: 500,
    max: 60000,
    name: 'DISPATCH_POLL_INTERVAL_MS',
  }),
  dispatchBatchSize: parseBoundedInt(process.env.DISPATCH_BATCH_SIZE, 50, {
    min: 1,
    max: 500,
    name: 'DISPATCH_BATCH_SIZE',
  }),
  trackingHeartbeatSec: parseBoundedInt(process.env.TRACKING_HEARTBEAT_SEC, 15, {
    min: 1,
    max: 60,
    name: 'TRACKING_HEARTBEAT_SEC',
  }),
  trackingResyncSec: parseBoundedInt(process.env.TRACKING_RESYNC_SEC, 30, {
    min: 1,
    max: 300,
    name: 'TRACKING_RESYNC_SEC',
  }),
  trackingMaxStreams: parseBoundedInt(process.env.TRACKING_MAX_STREAMS, 5000, {
    min: 1,
    max: 100000,
    name: 'TRACKING_MAX_STREAMS',
  }),
  trackingMaxStreamsPerUser: parseBoundedInt(process.env.TRACKING_MAX_STREAMS_PER_USER, 10, {
    min: 1,
    max: 1000,
    name: 'TRACKING_MAX_STREAMS_PER_USER',
  }),
  aiSupportProvider: parseAiSupportProvider(process.env.AI_SUPPORT_PROVIDER),
  aiSupportModel: process.env.AI_SUPPORT_MODEL?.trim() || '',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY?.trim() || '',
  aiSupportTimeoutMs: parseBoundedInt(process.env.AI_SUPPORT_TIMEOUT_MS, 10_000, {
    min: 500,
    max: 20000,
    name: 'AI_SUPPORT_TIMEOUT_MS',
  }),
  apiRateLimitPerMin: parseBoundedInt(process.env.API_RATE_LIMIT_PER_MIN, 6000, {
    min: 10,
    max: 100_000,
    name: 'API_RATE_LIMIT_PER_MIN',
  }),
  supportRateLimitPerMin: parseBoundedInt(process.env.SUPPORT_RATE_LIMIT_PER_MIN, 10, {
    min: 1,
    max: 1000,
    name: 'SUPPORT_RATE_LIMIT_PER_MIN',
  }),
};

const DEFAULT_IN_ATTEMPT_RETRY_BASE_MS = 200;
const ROUTING_LEASE_SAFETY_OVERHEAD_MS = 2000;

function assertFinitePositiveNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a finite positive number (received ${String(value)}).`);
  }
}

function assertNonNegativeInteger(value, name) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer (received ${String(value)}).`);
  }
}

/**
 * Computes the minimum safe routing job lease duration based on actual configured
 * per-attempt timeout, in-attempt retries, exponential retry backoff, and DB overhead.
 */
export function computeMinSafeRoutingLeaseMs(config = env) {
  assertFinitePositiveNumber(config?.routingAttemptTimeoutMs, 'ROUTING_ATTEMPT_TIMEOUT_MS');
  assertNonNegativeInteger(config?.routingMaxInAttemptRetries, 'ROUTING_MAX_IN_ATTEMPT_RETRIES');

  const retries = config.routingMaxInAttemptRetries;
  const attempts = retries + 1;
  let retryBackoffMs = 0;
  for (let i = 0; i < retries; i += 1) {
    retryBackoffMs += DEFAULT_IN_ATTEMPT_RETRY_BASE_MS * 2 ** i;
  }
  const worstCaseAttemptMs = attempts * config.routingAttemptTimeoutMs + retryBackoffMs;
  if (!Number.isFinite(worstCaseAttemptMs)) {
    throw new Error('Computed worst-case routing attempt duration is not finite.');
  }
  return {
    attempts,
    retryBackoffMs,
    worstCaseAttemptMs,
    overheadMs: ROUTING_LEASE_SAFETY_OVERHEAD_MS,
    minSafeLeaseMs: worstCaseAttemptMs + ROUTING_LEASE_SAFETY_OVERHEAD_MS,
  };
}

/**
 * Validates routing provider configuration and lease/timeout safety at startup.
 * Rejects mock_routing in production, requires GOOGLE_MAPS_API_KEY when google_routes
 * is active, and fails fast if ROUTING_JOB_LEASE_MS is invalid or too short for
 * worst-case attempts. Exact boundary equality (lease === minSafeLeaseMs) is valid.
 */
export function validateRoutingConfig(config = env) {
  const prod = config?.nodeEnv === 'production';
  if (!ALLOWED_ROUTING_PROVIDERS.has(config?.routingProvider)) {
    throw new Error(
      `Invalid ROUTING_PROVIDER "${config?.routingProvider}". Allowed values: ${[...ALLOWED_ROUTING_PROVIDERS].join(', ')}.`,
    );
  }
  if (prod && config.routingProvider === 'mock_routing') {
    throw new Error(
      'ROUTING_PROVIDER=mock_routing is forbidden in production (NODE_ENV=production). Configure google_routes.',
    );
  }
  if (config?.routingProvider === 'google_routes' && !config.googleMapsApiKey) {
    throw new Error(
      'GOOGLE_MAPS_API_KEY is required when ROUTING_PROVIDER=google_routes.',
    );
  }

  assertFinitePositiveNumber(config?.routingJobLeaseMs, 'ROUTING_JOB_LEASE_MS');
  const leaseCheck = computeMinSafeRoutingLeaseMs(config);
  if (config.routingJobLeaseMs < leaseCheck.minSafeLeaseMs) {
    throw new Error(
      `Unsafe routing lease configuration: ROUTING_JOB_LEASE_MS (${config.routingJobLeaseMs}ms) must be >= ${leaseCheck.minSafeLeaseMs}ms ` +
        `for ROUTING_ATTEMPT_TIMEOUT_MS=${config.routingAttemptTimeoutMs}ms and ROUTING_MAX_IN_ATTEMPT_RETRIES=${config.routingMaxInAttemptRetries} ` +
        `(worst-case provider call ${leaseCheck.worstCaseAttemptMs}ms + ${leaseCheck.overheadMs}ms safety overhead).`,
    );
  }

  if (config.routingProvider === 'mock_routing') {
    console.warn('[Routing] Running in SIMULATED mock_routing mode — not real road routing.');
  }
}

/**
 * Validates dispatch settings that depend on each other. Each value's own range is checked
 * when it is parsed.
 */
export function validateDispatchConfig(config = env) {
  if (config?.dispatchMaxRadiusM < config?.dispatchInitialRadiusM) {
    throw new Error(
      `DISPATCH_MAX_RADIUS_M (${config.dispatchMaxRadiusM}) must be >= DISPATCH_INITIAL_RADIUS_M (${config.dispatchInitialRadiusM}).`,
    );
  }
}

/**
 * Reports an incomplete AI configuration. It never stops startup, because support answers work
 * without AI.
 */
export function validateSupportConfig(config = env) {
  if (config.aiSupportProvider !== 'none' && !(config.aiSupportModel && config.anthropicApiKey)) {
    console.warn(
      '[Support] AI_SUPPORT_PROVIDER is set, but AI_SUPPORT_MODEL or ANTHROPIC_API_KEY is missing. Support answers will not use AI.',
    );
  }
}

const EVAL_SECRET_MIN_LENGTH = 32;

/** Why evaluation mode must not run with this configuration, or null when it may. */
export function getEvalConfigProblem(config = env) {
  if (config.nodeEnv === 'production') {
    return 'EVAL_MODE_ENABLED=true is forbidden in production (NODE_ENV=production).';
  }
  if (config.evalSecret && config.evalSecret.length < EVAL_SECRET_MIN_LENGTH) {
    return `EVAL_SECRET must be empty or have at least ${EVAL_SECRET_MIN_LENGTH} characters when EVAL_MODE_ENABLED=true.`;
  }
  return null;
}

/** Stops startup when evaluation mode is switched on unsafely. */
export function validateEvalConfig(config = env) {
  if (!config.evalModeEnabled) {
    return;
  }
  const problem = getEvalConfigProblem(config);
  if (problem) {
    throw new Error(problem);
  }
  console.warn('[Eval] Evaluation mode is ON: POST /api/eval/actors issues test accounts to anyone who can reach it.');
}

const ALLOWED_NODE_ENVS = new Set(['development', 'test', 'staging', 'production']);
const MIN_DEPLOYED_JWT_SECRET_LENGTH = 32;

/**
 * Stops startup when a secret the API can't work without is missing. Staging and production also
 * refuse weak session secrets, because anyone who guesses one can sign in as any user.
 *
 * An unknown NODE_ENV is refused too: a typo such as "prod" would silently switch off everything
 * that is only enforced in production. The messages name variables, never their values.
 */
export function validateSecretsConfig(config = env) {
  if (!ALLOWED_NODE_ENVS.has(config.nodeEnv)) {
    throw new Error(
      `Invalid NODE_ENV "${config.nodeEnv}". Allowed values: ${[...ALLOWED_NODE_ENVS].join(', ')}.`,
    );
  }

  const required = {
    JWT_ACCESS_SECRET: config.jwtAccessSecret,
    JWT_REFRESH_SECRET: config.jwtRefreshSecret,
    PAYMENT_WEBHOOK_SECRET: config.paymentWebhookSecret,
  };
  const missing = Object.keys(required).filter((name) => !required[name]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}. See backend/.env.example.`);
  }

  if (!['staging', 'production'].includes(config.nodeEnv)) {
    return;
  }
  for (const name of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
    if (required[name].length < MIN_DEPLOYED_JWT_SECRET_LENGTH || required[name].startsWith('replace-with-')) {
      throw new Error(
        `${name} must be a random value of at least ${MIN_DEPLOYED_JWT_SECRET_LENGTH} characters when NODE_ENV=${config.nodeEnv}.`,
      );
    }
  }
  if (config.jwtAccessSecret === config.jwtRefreshSecret) {
    throw new Error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different.');
  }
}

/** Every provider with an adapter in src/gateways. */
const ALLOWED_PAYMENT_PROVIDERS = new Set(['mock_gateway']);

/**
 * Validates payment gateway configuration at startup.
 * Rejects providers that don't exist, and mock/simulated ones in production so simulated mode
 * can never be presented as real payment processing.
 */
export function validatePaymentConfig(config = env) {
  if (!ALLOWED_PAYMENT_PROVIDERS.has(config.paymentProvider)) {
    throw new Error(
      `Invalid PAYMENT_PROVIDER "${config.paymentProvider}". Allowed values: ${[...ALLOWED_PAYMENT_PROVIDERS].join(', ')}.`,
    );
  }
  if (config.nodeEnv === 'production' && config.paymentProvider === 'mock_gateway') {
    throw new Error(
      'PAYMENT_PROVIDER=mock_gateway is forbidden in production (NODE_ENV=production). Configure a real payment provider.',
    );
  }
  if (config.paymentProvider === 'mock_gateway') {
    console.warn('[Payment] Running in SIMULATED mock_gateway mode — not real payment processing.');
  }
}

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
    `[Env] Variables present — NODE_ENV: ${Boolean(process.env.NODE_ENV?.trim())}, PORT: ${Boolean(process.env.PORT?.trim())}, CLIENT_URL: ${Boolean(process.env.CLIENT_URL?.trim())}, MONGODB_URI: ${Boolean(env.mongoUri)}, DATABASE_URL: ${Boolean(env.mysqlUrl)}, REDIS_URL: ${Boolean(env.redisUrl)}, JWT_ACCESS_SECRET: ${Boolean(env.jwtAccessSecret)}, JWT_REFRESH_SECRET: ${Boolean(env.jwtRefreshSecret)}, PAYMENT_PROVIDER: ${env.paymentProvider}, PAYMENT_WEBHOOK_SECRET: ${Boolean(env.paymentWebhookSecret)}, ROUTING_PROVIDER: ${env.routingProvider}, GOOGLE_MAPS_API_KEY: ${Boolean(env.googleMapsApiKey)}`,
  );
}
