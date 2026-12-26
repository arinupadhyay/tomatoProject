import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { getRedisClient } from '../config/redis.js';
import { RiderLocationHistory } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { validateCoordinates } from '../utils/orderPricing.js';

export const RIDER_LOCATION_CHANNEL = 'riders:location';
/** One rider's updates only, so a tracking stream never receives other riders' positions. */
export const riderLocationChannel = (riderId) => `riders:location-updates:${riderId}`;

const GEO_KEY = 'riders:geo';
const metaKey = (riderId) => `riders:location:${riderId}`;
const heartbeatKey = (riderId) => `riders:heartbeat:${riderId}`;
const historySampleKey = (riderId) => `riders:history-sample:${riderId}`;

// Redis GEO commands reject latitudes outside the Web Mercator limits.
const MAX_GEO_LATITUDE = 85.05112878;
const MAX_FUTURE_SKEW_MS = 10_000;
// The last known position outlives the heartbeat, but only the heartbeat means "online".
const LOCATION_META_TTL_SEC = 24 * 60 * 60;
const HISTORY_SAMPLE_INTERVAL_SEC = 30;
const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Compares and stores in one step, so two pings that arrive out of order can never leave
 * the older one in place. Returns { accepted, storedRecordedAtMs, shouldSampleHistory }.
 */
const RECORD_LOCATION_LUA = `
local stored = redis.call('HGET', KEYS[1], 'recordedAt')
if stored and tonumber(stored) > tonumber(ARGV[4]) then
  return { 0, stored, 0 }
end
redis.call('GEOADD', KEYS[3], ARGV[2], ARGV[3], ARGV[1])
redis.call('HSET', KEYS[1],
  'longitude', ARGV[2],
  'latitude', ARGV[3],
  'recordedAt', ARGV[4],
  'lastUpdatedAt', ARGV[5],
  'heading', ARGV[6],
  'speedKmh', ARGV[7]
)
redis.call('EXPIRE', KEYS[1], ARGV[8])
redis.call('SET', KEYS[2], ARGV[5], 'EX', ARGV[9])
local sampled = redis.call('SET', KEYS[4], '1', 'NX', 'EX', ARGV[10])
return { 1, ARGV[4], sampled and 1 or 0 }
`;

// Re-checks the heartbeat so a rider who has just come back is not removed.
const REMOVE_IF_OFFLINE_LUA = `
if redis.call('EXISTS', KEYS[2]) == 0 then
  return redis.call('ZREM', KEYS[1], ARGV[1])
end
return 0
`;

function locationUnavailable() {
  return new AppError(
    'Rider location service is temporarily unavailable.',
    503,
    'RIDER_LOCATION_UNAVAILABLE',
  );
}

/** Runs commands on the shared Redis client and reports any Redis failure as a 503. */
async function withRedis(run) {
  const client = getRedisClient();
  if (!client || client.status !== 'ready') {
    throw locationUnavailable();
  }
  try {
    return await run(client);
  } catch (err) {
    console.error(`[RiderLocation] Redis command failed: ${err?.message || 'Unknown error'}`);
    throw locationUnavailable();
  }
}

function resolveRecordedAtMs(timestamp, nowMs) {
  if (timestamp === undefined || timestamp === null) {
    return nowMs;
  }
  const recordedAtMs = new Date(timestamp).getTime();
  if (Number.isNaN(recordedAtMs) || recordedAtMs > nowMs + MAX_FUTURE_SKEW_MS) {
    throw new AppError('Location timestamp is invalid or in the future.', 400, 'INVALID_TIMESTAMP');
  }
  if (recordedAtMs < nowMs - env.riderLocationTtlSec * 1000) {
    throw new AppError('Location update is too old.', 409, 'STALE_LOCATION');
  }
  // A slightly fast phone clock must not block that rider's next updates.
  return Math.min(recordedAtMs, nowMs);
}

/** Notifies tracking consumers. Never fails the caller, because the position is already stored. */
export async function publishLocationChange(location) {
  try {
    const message = JSON.stringify(location);
    await withRedis((redis) =>
      Promise.all([
        redis.publish(RIDER_LOCATION_CHANNEL, message),
        redis.publish(riderLocationChannel(location.riderId), message),
      ]),
    );
    return true;
  } catch {
    return false;
  }
}

/** Saves a sampled breadcrumb. Callers don't await it, so MongoDB can't slow a GPS request. */
async function saveLocationHistory(location) {
  if (mongoose.connection.readyState !== 1) {
    return;
  }
  try {
    await RiderLocationHistory.create({
      riderId: location.riderId,
      location: { type: 'Point', coordinates: [location.longitude, location.latitude] },
      heading: location.heading,
      speedKmh: location.speedKmh,
      recordedAt: new Date(location.recordedAt),
      expiresAt: new Date(Date.now() + HISTORY_RETENTION_MS),
    });
  } catch (err) {
    console.warn(`[RiderLocation] History not saved: ${err?.message || 'Unknown error'}`);
  }
}

/**
 * Stores a rider's latest position and refreshes the heartbeat that marks the rider online.
 * Callers must already have checked that the rider profile belongs to the authenticated user.
 */
export async function recordRiderLocation({
  riderId,
  latitude,
  longitude,
  heading = null,
  speedKmh = null,
  timestamp = null,
}) {
  const { lat, lng } = validateCoordinates(latitude, longitude, 'rider');
  if (Math.abs(lat) > MAX_GEO_LATITUDE) {
    throw new AppError('rider coordinates are outside the supported area.', 400, 'INVALID_COORDINATES');
  }
  const nowMs = Date.now();
  const recordedAtMs = resolveRecordedAtMs(timestamp, nowMs);

  const [accepted, , shouldSampleHistory] = await withRedis((redis) =>
    redis.eval(
      RECORD_LOCATION_LUA,
      4,
      metaKey(riderId),
      heartbeatKey(riderId),
      GEO_KEY,
      historySampleKey(riderId),
      riderId,
      String(lng),
      String(lat),
      String(recordedAtMs),
      String(nowMs),
      heading === null ? '' : String(heading),
      speedKmh === null ? '' : String(speedKmh),
      String(LOCATION_META_TTL_SEC),
      String(env.riderLocationTtlSec),
      String(HISTORY_SAMPLE_INTERVAL_SEC),
    ),
  );
  if (Number(accepted) !== 1) {
    throw new AppError('A newer location is already stored for this rider.', 409, 'STALE_LOCATION');
  }

  const location = {
    riderId,
    latitude: lat,
    longitude: lng,
    heading,
    speedKmh,
    recordedAt: new Date(recordedAtMs).toISOString(),
    lastUpdatedAt: new Date(nowMs).toISOString(),
  };
  void publishLocationChange(location);
  if (Number(shouldSampleHistory) === 1) {
    void saveLocationHistory(location);
  }
  return { ...location, onlineForSeconds: env.riderLocationTtlSec };
}

/** Returns the last known position, with `isFresh` telling whether the heartbeat is alive. */
export async function getRiderLocation(riderId) {
  const [meta, alive] = await withRedis((redis) =>
    Promise.all([redis.hgetall(metaKey(riderId)), redis.exists(heartbeatKey(riderId))]),
  );
  if (!meta?.recordedAt) {
    return null;
  }
  return {
    riderId,
    latitude: Number(meta.latitude),
    longitude: Number(meta.longitude),
    heading: meta.heading === '' ? null : Number(meta.heading),
    speedKmh: meta.speedKmh === '' ? null : Number(meta.speedKmh),
    recordedAt: new Date(Number(meta.recordedAt)).toISOString(),
    lastUpdatedAt: new Date(Number(meta.lastUpdatedAt)).toISOString(),
    isFresh: alive === 1,
  };
}

export async function isRiderLocationFresh(riderId) {
  return (await withRedis((redis) => redis.exists(heartbeatKey(riderId)))) === 1;
}

/**
 * Riders with a live heartbeat within `radiusMeters`, nearest first. Redis only suggests
 * candidates: callers must check eligibility in MySQL.
 */
export async function findNearbyRiders({ latitude, longitude, radiusMeters }) {
  const { lat, lng } = validateCoordinates(latitude, longitude, 'search');
  return withRedis(async (redis) => {
    const found = await redis.geosearch(
      GEO_KEY,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusMeters,
      'm',
      'ASC',
      'WITHDIST',
    );
    if (found.length === 0) {
      return [];
    }

    const heartbeats = await redis.mget(found.map(([riderId]) => heartbeatKey(riderId)));
    const nearby = [];
    const offlineIds = [];
    found.forEach(([riderId, distance], index) => {
      if (heartbeats[index] === null) {
        offlineIds.push(riderId);
      } else {
        nearby.push({ riderId, distanceMeters: Math.round(Number(distance)) });
      }
    });

    // GEO members have no TTL of their own, so riders who went silent are removed here.
    await Promise.all(
      offlineIds.map((riderId) =>
        redis.eval(REMOVE_IF_OFFLINE_LUA, 2, GEO_KEY, heartbeatKey(riderId), riderId),
      ),
    );
    return nearby;
  });
}

/** Marks a rider offline in Redis at once instead of waiting for the heartbeat to expire. */
export async function clearRiderPresence(riderId) {
  await withRedis((redis) =>
    redis.multi().del(heartbeatKey(riderId)).zrem(GEO_KEY, riderId).exec(),
  );
}
