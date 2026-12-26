import Redis from 'ioredis';
import { env } from './env.js';

let redisClient = null;
let hasBeenReady = false;
let redisStatus = env.redisUrl ? 'disconnected' : 'not_configured';

/**
 * Validates REDIS_URL format safely without printing any part of its value.
 */
function validateRedisUrlFormat(rawUrl) {
  if (/^REDIS_URL=/i.test(rawUrl)) {
    return 'REDIS_URL contains a duplicated "REDIS_URL=" prefix.';
  }
  if (!rawUrl.startsWith('redis://') && !rawUrl.startsWith('rediss://')) {
    return 'REDIS_URL must start with "redis://" or "rediss://".';
  }
  try {
    new URL(rawUrl);
  } catch {
    return 'REDIS_URL is not a valid URL (check for unencoded special characters in the password).';
  }
  return null;
}

/**
 * Produces a safe, credential-free diagnostic hint for Redis/ioredis errors.
 */
function getRedisDiagnosticHint(error) {
  const code = error?.code || '';
  const msg = typeof error?.message === 'string' ? error.message : '';

  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(msg)) {
    return 'Cannot reach Redis server — confirm Redis (or Valkey) is installed and running on the configured host/port.';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return 'DNS lookup failed — verify the hostname in REDIS_URL and your network connection.';
  }
  if (/NOAUTH|WRONGPASS|invalid password|AUTH/i.test(msg)) {
    return 'Authentication failed — check the username/password configured in REDIS_URL.';
  }
  if (code === 'ETIMEDOUT' || /timed out/i.test(msg)) {
    return 'Connection to Redis timed out — verify host, port, and firewall rules.';
  }
  if (/ERR|SSL|TLS/i.test(msg)) {
    return 'Redis protocol or TLS error — verify redis:// vs rediss:// matches your server configuration.';
  }

  return 'Check REDIS_URL format, Redis service status, and network/firewall settings.';
}

/**
 * Returns connection options suitable for BullMQ Queue and Worker instances.
 * BullMQ requires maxRetriesPerRequest: null and dedicated connections so
 * blocking queue operations never stall GEO/location commands.
 * Never log the returned object because it may contain a password.
 */
export function getBullMQConnectionOptions() {
  if (!env.redisUrl || validateRedisUrlFormat(env.redisUrl)) {
    return null;
  }

  const parsed = new URL(env.redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, '');

  const options = {
    host: parsed.hostname,
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 6379,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };

  if (parsed.username) {
    options.username = decodeURIComponent(parsed.username);
  }
  if (parsed.password) {
    options.password = decodeURIComponent(parsed.password);
  }
  if (dbPath && /^\d+$/.test(dbPath)) {
    options.db = Number.parseInt(dbPath, 10);
  }
  if (parsed.protocol === 'rediss:') {
    options.tls = {};
  }

  return options;
}

/**
 * Lazily creates the shared ioredis client used for latest rider locations,
 * GEO nearest-rider queries, availability TTLs, and short-lived dispatch locks.
 */
export function getRedisClient() {
  if (!env.redisUrl || validateRedisUrlFormat(env.redisUrl)) {
    return null;
  }

  if (!redisClient) {
    hasBeenReady = false;
    redisClient = new Redis(env.redisUrl, {
      lazyConnect: true,
      connectTimeout: 5000,
      maxRetriesPerRequest: 3,
      retryStrategy(times) {
        // Stop retrying after 3 attempts during initial failure to avoid log spam. Once Redis has
        // worked, keep trying, so an outage doesn't leave this process without Redis for good.
        if (times > 3 && !hasBeenReady) {
          return null;
        }
        return Math.min(times * 250, 5000);
      },
    });

    // Attach event listeners so unhandled 'error' events never crash the process.
    redisClient.on('ready', () => {
      hasBeenReady = true;
      redisStatus = 'connected';
    });
    redisClient.on('end', () => {
      redisStatus = env.redisUrl ? 'disconnected' : 'not_configured';
    });
    redisClient.on('error', () => {
      if (redisStatus === 'connected') {
        redisStatus = 'disconnected';
      }
    });
  }

  return redisClient;
}

/**
 * Creates a separate connection for Pub/Sub, because a subscribed connection can't run other
 * commands. It reconnects for as long as it is open. The caller subscribes on every 'ready' event
 * and must disconnect it.
 */
export function createRedisSubscriber() {
  const client = getRedisClient();
  if (!client) {
    return null;
  }
  const subscriber = client.duplicate({
    lazyConnect: false,
    autoResubscribe: false,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 250, 5000),
  });
  // Unhandled 'error' events would crash the process. The client reconnects by itself.
  subscriber.on('error', () => {});
  return subscriber;
}

/**
 * Connects to Redis and verifies responsiveness with PING.
 * Does not block server startup if REDIS_URL is unset or Redis is offline.
 */
export async function connectRedis() {
  if (!env.redisUrl) {
    redisStatus = 'not_configured';
    console.warn('[Redis] REDIS_URL is not set. Skipping Redis connection.');
    return false;
  }

  const formatError = validateRedisUrlFormat(env.redisUrl);
  if (formatError) {
    redisStatus = 'disconnected';
    console.error(`[Redis] Invalid configuration: ${formatError}`);
    return false;
  }

  try {
    const client = getRedisClient();
    if (client.status === 'wait' || client.status === 'end' || client.status === 'close') {
      await client.connect();
    }
    const pong = await client.ping();
    if (pong !== 'PONG') {
      throw new Error(`Unexpected PING response`);
    }
    redisStatus = 'connected';
    console.log('[Redis] Connected successfully.');
    return true;
  } catch (error) {
    redisStatus = 'disconnected';
    const errorCode = error?.code ? ` (${error.code})` : '';
    console.error(`[Redis] Connection failed: ${error.name}${errorCode}`);
    console.error(`[Redis] Hint: ${getRedisDiagnosticHint(error)}`);

    // Cleanly release the failed client so idle sockets/timers do not linger.
    if (redisClient && redisClient.status !== 'end') {
      redisClient.disconnect();
    }
    return false;
  }
}

/**
 * Gracefully disconnects the shared Redis client, if initialized.
 */
export async function disconnectRedis() {
  if (!redisClient) {
    return;
  }

  const client = redisClient;
  redisClient = null;

  if (client.status === 'end' || client.status === 'wait') {
    redisStatus = env.redisUrl ? 'disconnected' : 'not_configured';
    return;
  }

  try {
    await client.quit();
    console.log('[Redis] Disconnected cleanly.');
  } catch (error) {
    client.disconnect();
    console.error(`[Redis] Error during disconnect: ${error.name}`);
  } finally {
    redisStatus = env.redisUrl ? 'disconnected' : 'not_configured';
  }
}

/**
 * Returns a safe Redis status label for health checks without exposing credentials.
 */
export function getRedisStatus() {
  if (!env.redisUrl) {
    return 'not_configured';
  }

  if (!redisClient) {
    return redisStatus;
  }

  const statusMap = {
    wait: 'disconnected',
    reconnecting: 'connecting',
    connecting: 'connecting',
    connect: 'connecting',
    ready: 'connected',
    close: 'disconnected',
    end: 'disconnected',
  };

  return statusMap[redisClient.status] || redisStatus;
}
