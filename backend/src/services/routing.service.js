import { env } from '../config/env.js';
import { getRedisClient } from '../config/redis.js';
import { validateCoordinates } from '../utils/orderPricing.js';
import { GOOGLE_ROUTES_FIELD_MASK } from '../routing/googleMapsRoutes.adapter.js';
import '../routing/mockRouting.adapter.js';
import {
  getRoutingProvider,
  normalizeRoutingPreference,
  normalizeTravelMode,
} from '../routing/routingProvider.interface.js';

const CACHE_SCHEMA_VERSION = 'v1';

// In-process single-flight map to coalesce concurrent identical route requests.
const inFlightRequests = new Map();

function roundCoord(value, decimals = 6) {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  // Avoid negative zero ("-0.000000") in cache and deduplication keys.
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(decimals);
}

/**
 * Builds a deterministic, credential-free canonical key shared by both Redis
 * caching and in-process in-flight deduplication. Uses 6 decimal places to
 * match MySQL DECIMAL(9, 6) coordinate precision.
 */
export function buildRoutingCacheKey({
  provider,
  origin,
  destination,
  travelMode,
  routingPreference,
  configTag = 'default',
}) {
  const oLat = roundCoord(origin.lat, 6);
  const oLng = roundCoord(origin.lng, 6);
  const dLat = roundCoord(destination.lat, 6);
  const dLng = roundCoord(destination.lng, 6);
  return `routing:${CACHE_SCHEMA_VERSION}:${provider}:${configTag}:${travelMode}:${routingPreference}:${oLat},${oLng}:${dLat},${dLng}`;
}

export function getRoutingCacheTtlSec(routingPreference, config = env) {
  return routingPreference === 'TRAFFIC_AWARE'
    ? config.routingTrafficCacheTtlSec
    : config.routingStaticCacheTtlSec;
}

function getProviderConfigTag(providerName) {
  if (providerName === 'google_routes') {
    // Short tag reflecting non-secret request shape (never includes API key).
    return `fm${GOOGLE_ROUTES_FIELD_MASK.split(',').length}`;
  }
  return 'sim1';
}

function isRedisReady(redis) {
  return Boolean(redis && redis.status === 'ready');
}

async function readCache(redis, cacheKey) {
  if (!isRedisReady(redis)) {
    return null;
  }
  try {
    const raw = await redis.get(cacheKey);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed.distanceMeters !== 'number' ||
      typeof parsed.durationSeconds !== 'number' ||
      typeof parsed.routeSource !== 'string'
    ) {
      return null;
    }
    return {
      ...parsed,
      cacheHit: true,
    };
  } catch {
    return null;
  }
}

async function writeCache(redis, cacheKey, value, ttlSec) {
  if (!isRedisReady(redis) || !Number.isInteger(ttlSec) || ttlSec <= 0) {
    return;
  }
  try {
    const payload = {
      provider: value.provider,
      routeSource: value.routeSource,
      isApproximate: Boolean(value.isApproximate),
      isSimulated: Boolean(value.isSimulated),
      travelMode: value.travelMode,
      routingPreference: value.routingPreference,
      distanceMeters: value.distanceMeters,
      durationSeconds: value.durationSeconds,
      staticDurationSeconds: value.staticDurationSeconds,
      encodedPolyline: value.encodedPolyline ?? null,
      fetchedAt: value.fetchedAt,
    };
    await redis.set(cacheKey, JSON.stringify(payload), 'EX', ttlSec);
  } catch {
    // Cache write failures must never break routing responses.
  }
}

/**
 * Computes a route using the configured (or injected) routing provider with:
 * - Strict coordinate validation (accepts (0, 0); distinguishes missing vs invalid)
 * - Redis caching with separate TTLs for TRAFFIC_AWARE vs TRAFFIC_UNAWARE
 * - Canonical 6-decimal coordinate keys matching MySQL DECIMAL(9, 6) shared
 *   across both Redis cache and in-process single-flight deduplication
 * - Preservation of original routeSource and `isApproximate` metadata on cache hits
 *   (`isApproximate: true` = fallback/simulated route; `false` = provider-derived
 *   road route, though any derived ETA is still an estimate, not a guarantee)
 *
 * Does NOT perform ETA calculation or Haversine fallback on provider errors.
 */
export async function computeRoute(
  {
    origin,
    destination,
    travelMode = 'TWO_WHEELER',
    routingPreference = 'TRAFFIC_AWARE',
  },
  {
    providerName = env.routingProvider,
    providerImpl = null,
    redisClient = undefined,
    config = env,
  } = {},
) {
  const validOrigin = validateCoordinates(origin?.lat, origin?.lng, 'origin');
  const validDest = validateCoordinates(destination?.lat, destination?.lng, 'destination');
  const mode = normalizeTravelMode(travelMode);
  const preference = normalizeRoutingPreference(routingPreference);

  const provider = providerImpl || getRoutingProvider(providerName);
  const resolvedProviderName = provider.provider || providerName;
  const cacheKey = buildRoutingCacheKey({
    provider: resolvedProviderName,
    origin: validOrigin,
    destination: validDest,
    travelMode: mode,
    routingPreference: preference,
    configTag: getProviderConfigTag(resolvedProviderName),
  });

  const redis = redisClient !== undefined ? redisClient : getRedisClient();

  const cached = await readCache(redis, cacheKey);
  if (cached) {
    return cached;
  }

  if (inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey);
  }

  const promise = (async () => {
    const result = await provider.computeRoute({
      origin: validOrigin,
      destination: validDest,
      travelMode: mode,
      routingPreference: preference,
    });

    const normalized = {
      ...result,
      cacheHit: false,
    };

    const ttlSec = getRoutingCacheTtlSec(preference, config);
    await writeCache(redis, cacheKey, normalized, ttlSec);

    return normalized;
  })().finally(() => {
    inFlightRequests.delete(cacheKey);
  });

  inFlightRequests.set(cacheKey, promise);
  return promise;
}

export function __getInFlightCountForTests() {
  return inFlightRequests.size;
}
