import { computeMinSafeRoutingLeaseMs, env } from '../config/env.js';
import { getRedisClient } from '../config/redis.js';
import { computeDistanceMeters } from '../utils/orderPricing.js';
import { ORDER_STATUS, isTerminalOrderStatus } from '../utils/orderStateMachine.js';
import { computeOrderEta } from './eta.service.js';
import { computeRoute } from './routing.service.js';
import { publishEtaChange } from './trackingEvents.service.js';

/**
 * The ETA shown while an order is tracked.
 *
 * Before a rider is assigned it comes from the route and preparation time stored in MySQL. After
 * that it is worked out from the rider's position and kept only in Redis, so GPS updates never
 * write to MySQL. It is refreshed only while someone is tracking the order.
 */

export const ETA_REASON = Object.freeze({
  ORDER_NOT_CONFIRMED: 'ORDER_NOT_CONFIRMED',
  ORDER_FINISHED: 'ORDER_FINISHED',
  ROUTE_UNAVAILABLE: 'ROUTE_UNAVAILABLE',
  RIDER_LOCATION_MISSING: 'RIDER_LOCATION_MISSING',
  RIDER_LOCATION_STALE: 'RIDER_LOCATION_STALE',
  LIVE_DATA_UNAVAILABLE: 'LIVE_DATA_UNAVAILABLE',
  ROUTING_UNAVAILABLE: 'ROUTING_UNAVAILABLE',
  CALCULATING: 'CALCULATING',
});

const LEG = Object.freeze({ TO_RESTAURANT: 'TO_RESTAURANT', TO_CUSTOMER: 'TO_CUSTOMER' });
const LEG_BY_STATUS = {
  [ORDER_STATUS.RIDER_ASSIGNED]: LEG.TO_RESTAURANT,
  [ORDER_STATUS.PICKED_UP]: LEG.TO_CUSTOMER,
  [ORDER_STATUS.OUT_FOR_DELIVERY]: LEG.TO_CUSTOMER,
};

const MIN_MOVEMENT_METERS = 100;
// Refreshed after REFRESH_AGE even if the rider stands still, and never shown past MAX_AGE.
const REFRESH_AGE_MS = 120_000;
const MAX_AGE_MS = 180_000;
const OVERDUE_GRACE_MS = 60_000;
const RETRY_DELAY_MS = 15_000;
const ETA_TTL_SEC = 24 * 60 * 60;

const etaKey = (orderId) => `tracking:eta:${orderId}`;
// Naming the leg and rider lets a pickup or a new rider start a calculation at once.
const gateKey = (order) => `tracking:eta-gate:${order.id}:${order.rider.id}:${LEG_BY_STATUS[order.status]}`;

/** True while the order has a rider whose position decides the ETA. */
export function hasLiveLeg(order) {
  return Boolean(order.rider && LEG_BY_STATUS[order.status]);
}

function parseEta(raw) {
  try {
    const eta = JSON.parse(raw);
    return Number.isFinite(eta?.estimatedDeliveryAtMs) && Number.isFinite(eta?.calculatedAtMs)
      ? eta
      : null;
  } catch {
    return null;
  }
}

/** Reads the last calculated ETA and whether the latest attempt failed. Throws without Redis. */
export async function readLiveEta(order) {
  const [rawEta, gate] = await getRedisClient().mget(etaKey(order.id), gateKey(order));
  const eta = parseEta(rawEta);
  return {
    // An ETA worked out for an earlier rider says nothing about this one.
    eta: eta?.riderId === order.rider.id ? eta : null,
    lastAttemptFailed: gate === 'failed',
  };
}

/** Whether the rider moved enough, or enough time passed, to be worth a routing request. */
export function needsEtaRefresh(order, { location, eta }, now = Date.now()) {
  if (!hasLiveLeg(order) || !location?.isFresh) {
    return false;
  }
  const leg = LEG_BY_STATUS[order.status];
  if (leg === LEG.TO_RESTAURANT && order.routeDurationSeconds === null) {
    return false;
  }
  if (!eta || eta.leg !== leg) {
    return true;
  }
  const ageMs = now - eta.calculatedAtMs;
  if (ageMs >= REFRESH_AGE_MS) {
    return true;
  }
  return (
    ageMs >= env.etaMinRecalcIntervalSec * 1000 &&
    (now >= eta.estimatedDeliveryAtMs ||
      computeDistanceMeters(eta.fromLat, eta.fromLng, location.latitude, location.longitude) >=
        MIN_MOVEMENT_METERS)
  );
}

async function calculateEta(order, location) {
  const leg = LEG_BY_STATUS[order.status];
  const target = leg === LEG.TO_RESTAURANT ? order.restaurant : order.destination;
  const route = await computeRoute({
    origin: { lat: location.latitude, lng: location.longitude },
    destination: { lat: target.latitude, lng: target.longitude },
  });
  const toRestaurant = leg === LEG.TO_RESTAURANT;
  const eta = computeOrderEta({
    status: order.status,
    avgPrepTimeMin: order.restaurant.avgPrepTimeMin,
    preparingAt: order.timestamps.preparingAt,
    riderToRestaurantSeconds: toRestaurant ? route.durationSeconds : 0,
    restaurantToCustomerSeconds: toRestaurant ? order.routeDurationSeconds : route.durationSeconds,
    routeSource: route.routeSource,
    isApproximate:
      route.isApproximate ||
      (toRestaurant && order.routeIsApproximate) ||
      // The route doesn't include the rider's stops for their other orders.
      order.rider.activeOrderCount > 1,
  });
  return {
    riderId: order.rider.id,
    leg,
    fromLat: location.latitude,
    fromLng: location.longitude,
    estimatedDeliveryAtMs: eta.estimatedDeliveryAt.getTime(),
    calculatedAtMs: eta.calculatedAt.getTime(),
    source: eta.etaSource,
    isApproximate: eta.isApproximate,
  };
}

/**
 * Calculates and stores a new ETA, unless another request or process has just done so. The gate
 * key allows one routing request per order at a time, and spaces out retries after a failure.
 * Never throws. Resolves to true when it made an attempt, whatever the outcome.
 */
export async function refreshLiveEta(order, location) {
  const redis = getRedisClient();
  if (!redis || redis.status !== 'ready') {
    return false;
  }
  try {
    const gateMs = Math.max(RETRY_DELAY_MS, computeMinSafeRoutingLeaseMs(env).minSafeLeaseMs);
    if ((await redis.set(gateKey(order), 'running', 'PX', gateMs, 'NX')) !== 'OK') {
      return false;
    }
    try {
      const eta = await calculateEta(order, location);
      await redis.set(etaKey(order.id), JSON.stringify(eta), 'EX', ETA_TTL_SEC);
    } catch (err) {
      console.warn(`[LiveEta] Not updated for order ${order.id}: ${err?.code || err?.name}`);
      await redis.set(gateKey(order), 'failed', 'PX', RETRY_DELAY_MS);
    }
    await publishEtaChange(order.id);
    return true;
  } catch (err) {
    console.warn(`[LiveEta] Redis unavailable: ${err?.message || 'Unknown error'}`);
    return false;
  }
}

function available(eta, now) {
  const remainingSeconds = Math.max(0, Math.round((eta.estimatedDeliveryAtMs - now) / 1000));
  return {
    isAvailable: true,
    reason: null,
    estimatedDeliveryAt: new Date(eta.estimatedDeliveryAtMs).toISOString(),
    remainingSeconds,
    remainingMinutes: Math.ceil(remainingSeconds / 60),
    calculatedAt: new Date(eta.calculatedAtMs).toISOString(),
    isApproximate: eta.isApproximate,
    source: eta.source,
    lastValid: null,
  };
}

/** `lastValid` is an old estimate for display as such. It never carries a remaining time. */
function unavailable(reason, lastEta = null) {
  return {
    isAvailable: false,
    reason,
    estimatedDeliveryAt: null,
    remainingSeconds: null,
    remainingMinutes: null,
    calculatedAt: null,
    isApproximate: null,
    source: null,
    lastValid: lastEta && {
      estimatedDeliveryAt: new Date(lastEta.estimatedDeliveryAtMs).toISOString(),
      calculatedAt: new Date(lastEta.calculatedAtMs).toISOString(),
      isFresh: false,
    },
  };
}

/** The ETA to show now. Null fields mean "unknown"; a real zero is `remainingSeconds: 0`. */
export function describeEta(order, live, now = Date.now()) {
  if (isTerminalOrderStatus(order.status)) {
    return unavailable(ETA_REASON.ORDER_FINISHED);
  }
  if (order.status === ORDER_STATUS.PENDING_PAYMENT) {
    return unavailable(ETA_REASON.ORDER_NOT_CONFIRMED);
  }

  if (!hasLiveLeg(order)) {
    if (order.routeDurationSeconds === null) {
      return unavailable(ETA_REASON.ROUTE_UNAVAILABLE);
    }
    // Recalculated from now, because the stored arrival time doesn't move while an order waits.
    const eta = computeOrderEta({
      status: order.status,
      avgPrepTimeMin: order.restaurant.avgPrepTimeMin,
      preparingAt: order.timestamps.preparingAt,
      restaurantToCustomerSeconds: order.routeDurationSeconds,
      routeSource: order.routeSource,
      isApproximate: order.routeIsApproximate,
      now: new Date(now),
    });
    return available(
      {
        estimatedDeliveryAtMs: eta.estimatedDeliveryAt.getTime(),
        calculatedAtMs: now,
        source: eta.etaSource,
        isApproximate: eta.isApproximate,
      },
      now,
    );
  }

  const { location, eta, lastAttemptFailed, isUnavailable } = live;
  if (!location) {
    return unavailable(
      isUnavailable ? ETA_REASON.LIVE_DATA_UNAVAILABLE : ETA_REASON.RIDER_LOCATION_MISSING,
      eta,
    );
  }
  if (!location.isFresh) {
    return unavailable(ETA_REASON.RIDER_LOCATION_STALE, eta);
  }
  if (
    eta &&
    now - eta.calculatedAtMs <= MAX_AGE_MS &&
    now <= eta.estimatedDeliveryAtMs + OVERDUE_GRACE_MS
  ) {
    return available(eta, now);
  }
  if (LEG_BY_STATUS[order.status] === LEG.TO_RESTAURANT && order.routeDurationSeconds === null) {
    return unavailable(ETA_REASON.ROUTE_UNAVAILABLE, eta);
  }
  if (isUnavailable) {
    return unavailable(ETA_REASON.LIVE_DATA_UNAVAILABLE, eta);
  }
  return unavailable(
    lastAttemptFailed ? ETA_REASON.ROUTING_UNAVAILABLE : ETA_REASON.CALCULATING,
    eta,
  );
}
