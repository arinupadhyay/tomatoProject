import { env } from '../config/env.js';
import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { computeDistanceMeters, validateCoordinates } from '../utils/orderPricing.js';
import { ORDER_STATUS, isTerminalOrderStatus } from '../utils/orderStateMachine.js';

export const DEFAULT_AVG_PREP_TIME_MIN = 20;
export const FALLBACK_ROAD_FACTOR = 1.3;
export const FALLBACK_SPEED_MPS = 22 / 3.6; // ~6.11 m/s (~22 km/h)

export const ROUTE_SOURCES = Object.freeze({
  HAVERSINE_FALLBACK: 'HAVERSINE_FALLBACK',
  GOOGLE_ROUTES: 'GOOGLE_ROUTES',
  MOCK_ROUTING: 'MOCK_ROUTING',
});

export const ETA_SOURCES = Object.freeze({
  HAVERSINE_FALLBACK: 'HAVERSINE_FALLBACK_ESTIMATE',
  GOOGLE_ROUTES: 'GOOGLE_ROUTES_ESTIMATE',
  MOCK_ROUTING: 'MOCK_ROUTING_ESTIMATE',
});

const PRE_DISPATCH_STATUSES = new Set([
  ORDER_STATUS.CONFIRMED,
  ORDER_STATUS.PREPARING,
  ORDER_STATUS.READY_FOR_PICKUP,
  ORDER_STATUS.SEARCHING_RIDER,
]);

const POST_PICKUP_STATUSES = new Set([
  ORDER_STATUS.PICKED_UP,
  ORDER_STATUS.OUT_FOR_DELIVERY,
]);

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

function resolveEtaSource(routeSource) {
  if (routeSource === ROUTE_SOURCES.GOOGLE_ROUTES) {
    return ETA_SOURCES.GOOGLE_ROUTES;
  }
  if (routeSource === ROUTE_SOURCES.MOCK_ROUTING) {
    return ETA_SOURCES.MOCK_ROUTING;
  }
  return ETA_SOURCES.HAVERSINE_FALLBACK;
}

function roundCoord6(value) {
  const num = Number(value);
  const rounded = Math.round(num * 1_000_000) / 1_000_000;
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(6);
}

/**
 * Compares two coordinate pairs at 6-decimal precision matching MySQL DECIMAL(9, 6).
 */
export function coordsMatch6dp(lat1, lng1, lat2, lng2) {
  return (
    roundCoord6(lat1) === roundCoord6(lat2) &&
    roundCoord6(lng1) === roundCoord6(lng2)
  );
}

/**
 * Computes an approximate road route using Haversine great-circle distance
 * multiplied by a conservative road tortuosity factor and average urban speed.
 * Throws MISSING_COORDINATES / INVALID_COORDINATES on bad inputs.
 */
export function computeFallbackRoute(originLat, originLng, destLat, destLng) {
  const origin = validateCoordinates(originLat, originLng, 'restaurant');
  const dest = validateCoordinates(destLat, destLng, 'delivery address');

  const straightLineMeters = computeDistanceMeters(
    origin.lat,
    origin.lng,
    dest.lat,
    dest.lng,
  );
  const distanceMeters = Math.max(0, Math.round(straightLineMeters * FALLBACK_ROAD_FACTOR));
  const durationSeconds =
    distanceMeters === 0 ? 0 : Math.max(1, Math.round(distanceMeters / FALLBACK_SPEED_MPS));

  return {
    routeSource: ROUTE_SOURCES.HAVERSINE_FALLBACK,
    isApproximate: true,
    distanceMeters,
    durationSeconds,
    encodedPolyline: null,
    origin,
    destination: dest,
  };
}

/**
 * Computes remaining kitchen preparation time in non-negative integer seconds.
 *
 * - CONFIRMED / PENDING_PAYMENT: full restaurant average preparation estimate.
 * - PREPARING: subtracts elapsed time since `preparingAt` (clamped at 0).
 *   Missing, invalid, or future `preparingAt` safely falls back to elapsed = 0.
 * - READY_FOR_PICKUP and later: 0 seconds remaining.
 */
export function computeRemainingPrepSeconds({
  status,
  avgPrepTimeMin,
  preparingAt = null,
  now = new Date(),
  warn = (msg) => console.warn(msg),
}) {
  const prepMinutes =
    typeof avgPrepTimeMin === 'number' && Number.isFinite(avgPrepTimeMin) && avgPrepTimeMin > 0
      ? avgPrepTimeMin
      : DEFAULT_AVG_PREP_TIME_MIN;
  const fullPrepSeconds = Math.max(0, Math.round(prepMinutes * 60));

  if (status === ORDER_STATUS.CONFIRMED || status === ORDER_STATUS.PENDING_PAYMENT) {
    return fullPrepSeconds;
  }

  if (status === ORDER_STATUS.PREPARING) {
    if (!preparingAt) {
      warn('[ETA] Missing preparingAt timestamp for PREPARING order; falling back to full prep estimate.');
      return fullPrepSeconds;
    }
    const prepDate = preparingAt instanceof Date ? preparingAt : new Date(preparingAt);
    if (Number.isNaN(prepDate.getTime())) {
      warn('[ETA] Invalid preparingAt timestamp for PREPARING order; falling back to full prep estimate.');
      return fullPrepSeconds;
    }
    const elapsedSeconds = Math.max(0, Math.floor((now.getTime() - prepDate.getTime()) / 1000));
    return Math.max(0, fullPrepSeconds - elapsedSeconds);
  }

  return 0;
}

/**
 * Computes a complete ETA breakdown using the approved Stage 4 formula:
 *
 * Pre-dispatch:
 *   remainingPrep + dispatchAllowance + pickupBuffer + restaurantToCustomer
 * Post-assignment (Stage 5):
 *   remainingPrep + riderToRestaurant + pickupBuffer + restaurantToCustomer
 * Post-pickup (Stage 6):
 *   riderToCustomer (passed as restaurantToCustomerSeconds)
 *
 * Note: even when `isApproximate` is false (provider-derived road route),
 * the resulting `estimatedDeliveryAt` is still an estimate, not a guarantee.
 */
export function computeOrderEta({
  status,
  avgPrepTimeMin,
  preparingAt = null,
  restaurantToCustomerSeconds,
  riderToRestaurantSeconds = 0,
  dispatchAllowanceSec = env.etaDispatchAllowanceSec,
  pickupBufferSec = env.etaPickupBufferSec,
  routeSource = ROUTE_SOURCES.HAVERSINE_FALLBACK,
  isApproximate = true,
  now = new Date(),
  warn,
}) {
  if (
    typeof restaurantToCustomerSeconds !== 'number' ||
    !Number.isFinite(restaurantToCustomerSeconds) ||
    restaurantToCustomerSeconds < 0
  ) {
    throw new AppError('Invalid restaurantToCustomerSeconds value.', 400, 'INVALID_ETA_INPUT');
  }
  if (
    typeof riderToRestaurantSeconds !== 'number' ||
    !Number.isFinite(riderToRestaurantSeconds) ||
    riderToRestaurantSeconds < 0
  ) {
    throw new AppError('Invalid riderToRestaurantSeconds value.', 400, 'INVALID_ETA_INPUT');
  }
  if (
    typeof dispatchAllowanceSec !== 'number' ||
    !Number.isFinite(dispatchAllowanceSec) ||
    dispatchAllowanceSec < 0
  ) {
    throw new AppError('Invalid dispatchAllowanceSec value.', 400, 'INVALID_ETA_INPUT');
  }
  if (
    typeof pickupBufferSec !== 'number' ||
    !Number.isFinite(pickupBufferSec) ||
    pickupBufferSec < 0
  ) {
    throw new AppError('Invalid pickupBufferSec value.', 400, 'INVALID_ETA_INPUT');
  }

  const calcTime = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(calcTime.getTime())) {
    throw new AppError('Invalid ETA calculation timestamp.', 400, 'INVALID_ETA_INPUT');
  }

  const remainingPrepSeconds = computeRemainingPrepSeconds({
    status,
    avgPrepTimeMin,
    preparingAt,
    now: calcTime,
    warn,
  });

  const safeDispatchAllowance = PRE_DISPATCH_STATUSES.has(status)
    ? Math.max(0, Math.round(dispatchAllowanceSec))
    : 0;
  const safeRiderToRestaurant = Math.max(0, Math.round(riderToRestaurantSeconds));
  const safePickupBuffer = POST_PICKUP_STATUSES.has(status)
    ? 0
    : Math.max(0, Math.round(pickupBufferSec));
  const safeRestToCust = Math.max(0, Math.round(restaurantToCustomerSeconds));

  const totalSeconds =
    remainingPrepSeconds +
    safeDispatchAllowance +
    safeRiderToRestaurant +
    safePickupBuffer +
    safeRestToCust;

  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
    throw new AppError('Computed ETA totalSeconds is invalid.', 400, 'INVALID_ETA_INPUT');
  }

  const etaMinutes = Math.ceil(totalSeconds / 60);
  const estimatedDeliveryAt = new Date(calcTime.getTime() + totalSeconds * 1000);
  if (Number.isNaN(estimatedDeliveryAt.getTime())) {
    throw new AppError('Computed estimatedDeliveryAt is invalid.', 400, 'INVALID_ETA_INPUT');
  }

  return {
    estimatedDeliveryAt,
    etaMinutes,
    totalSeconds,
    remainingPrepSeconds,
    dispatchAllowanceSeconds: safeDispatchAllowance,
    riderToRestaurantSeconds: safeRiderToRestaurant,
    pickupBufferSeconds: safePickupBuffer,
    restaurantToCustomerSeconds: safeRestToCust,
    etaSource: resolveEtaSource(routeSource),
    routeSource,
    isApproximate: Boolean(isApproximate),
    calculatedAt: calcTime,
  };
}

/**
 * Builds the OrderRoutingJob create payload using the actual persisted order.version.
 * Never hardcodes version 1.
 */
export function buildInitialRoutingJobData({
  orderId,
  expectedStatus,
  expectedVersion,
  originLat,
  originLng,
  destLat,
  destLng,
  travelMode = 'TWO_WHEELER',
  routingPreference = 'TRAFFIC_AWARE',
}) {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
    throw new AppError(
      'expectedVersion must be a positive integer derived from persisted order.version.',
      400,
      'INVALID_ORDER_VERSION',
    );
  }

  const origin = validateCoordinates(originLat, originLng, 'restaurant');
  const dest = validateCoordinates(destLat, destLng, 'delivery address');

  return {
    orderId,
    idempotencyKey: `route-init:${orderId}:v${expectedVersion}`,
    expectedStatus,
    expectedVersion,
    originLat: roundCoord6(origin.lat),
    originLng: roundCoord6(origin.lng),
    destLat: roundCoord6(dest.lat),
    destLng: roundCoord6(dest.lng),
    travelMode,
    routingPreference,
    status: 'PENDING',
    attempts: 0,
    maxAttempts: 4,
  };
}

/**
 * Initializes the immutable baseline fallback ETA, first OrderEtaHistory record,
 * and initial OrderRoutingJob inside the caller's MySQL transaction.
 *
 * Preconditions:
 * - Caller already holds a lock on the `orders` row (or just created it in this TX).
 * - Uses the ACTUAL persisted `order.version` (never hardcoded).
 * - Performs NO external routing HTTP calls.
 */
export async function initializeOrderEtaInTx(
  tx,
  {
    order,
    restaurant,
    now = new Date(),
    travelMode = 'TWO_WHEELER',
    routingPreference = 'TRAFFIC_AWARE',
  },
) {
  if (!order || !restaurant) {
    throw new AppError('Order and restaurant are required to initialize ETA.', 400, 'INVALID_ETA_INPUT');
  }
  if (order.status === ORDER_STATUS.PENDING_PAYMENT || isTerminalOrderStatus(order.status)) {
    return { initialized: false, reason: 'INELIGIBLE_ORDER_STATUS' };
  }

  const fallbackRoute = computeFallbackRoute(
    restaurant.latitude,
    restaurant.longitude,
    order.deliveryLat,
    order.deliveryLng,
  );

  const eta = computeOrderEta({
    status: order.status,
    avgPrepTimeMin: restaurant.avgPrepTimeMin,
    preparingAt: order.preparingAt ?? null,
    restaurantToCustomerSeconds: fallbackRoute.durationSeconds,
    riderToRestaurantSeconds: 0,
    routeSource: fallbackRoute.routeSource,
    isApproximate: true,
    now,
  });

  // Conditional guard ensures initialEstimatedDeliveryAt is set at most once.
  const updated = await tx.order.updateMany({
    where: {
      id: order.id,
      initialEstimatedDeliveryAt: null,
    },
    data: {
      initialEstimatedDeliveryAt: eta.estimatedDeliveryAt,
      estimatedDeliveryAt: eta.estimatedDeliveryAt,
      etaCalculatedAt: eta.calculatedAt,
      etaSource: eta.etaSource,
      etaIsApproximate: true,
      routeDistanceMeters: fallbackRoute.distanceMeters,
      routeDurationSeconds: fallbackRoute.durationSeconds,
      routePolyline: null,
      routeCalculatedAt: eta.calculatedAt,
      routeSource: fallbackRoute.routeSource,
      routeIsApproximate: true,
    },
  });

  if (updated.count !== 1) {
    return { initialized: false, reason: 'ALREADY_INITIALIZED' };
  }

  await tx.orderEtaHistory.create({
    data: {
      orderId: order.id,
      estimatedDeliveryAt: eta.estimatedDeliveryAt,
      etaMinutes: eta.etaMinutes,
      remainingPrepSeconds: eta.remainingPrepSeconds,
      dispatchAllowanceSeconds: eta.dispatchAllowanceSeconds,
      riderToRestaurantSeconds: eta.riderToRestaurantSeconds,
      pickupBufferSeconds: eta.pickupBufferSeconds,
      restaurantToCustomerSeconds: eta.restaurantToCustomerSeconds,
      etaSource: eta.etaSource,
      routeSource: eta.routeSource,
      isApproximate: true,
      triggerStatus: order.status,
      orderVersion: order.version,
      isInitial: true,
      calculatedAt: eta.calculatedAt,
    },
  });

  const jobData = buildInitialRoutingJobData({
    orderId: order.id,
    expectedStatus: order.status,
    expectedVersion: order.version,
    originLat: fallbackRoute.origin.lat,
    originLng: fallbackRoute.origin.lng,
    destLat: fallbackRoute.destination.lat,
    destLng: fallbackRoute.destination.lng,
    travelMode,
    routingPreference,
  });

  let routingJobCreated = false;
  const existingJob = await tx.orderRoutingJob.findUnique({
    where: { idempotencyKey: jobData.idempotencyKey },
    select: { id: true },
  });
  if (!existingJob) {
    await tx.orderRoutingJob.create({ data: jobData });
    routingJobCreated = true;
  }

  return {
    initialized: true,
    eta,
    fallbackRoute,
    routingJobCreated,
    idempotencyKey: jobData.idempotencyKey,
  };
}

/**
 * Idempotent recovery helper for confirmed non-terminal orders that are missing
 * an initial ETA (e.g., if coordinates were invalid at payment confirmation time).
 *
 * Lock order: `orders` (FOR UPDATE) FIRST. Never overwrites existing ETA or route data.
 */
export async function ensureOrderEtaInitialized({
  orderId,
  now = new Date(),
  prismaClient = null,
} = {}) {
  const prisma = prismaClient || requirePrisma();

  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT id, restaurantId, status, version, preparingAt, deliveryLat, deliveryLng,
             initialEstimatedDeliveryAt
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `;
    const lockedOrder = rows[0];
    if (!lockedOrder) {
      return { initialized: false, reason: 'ORDER_NOT_FOUND' };
    }
    if (
      lockedOrder.status === ORDER_STATUS.PENDING_PAYMENT ||
      isTerminalOrderStatus(lockedOrder.status)
    ) {
      return { initialized: false, reason: 'INELIGIBLE_ORDER_STATUS' };
    }
    if (lockedOrder.initialEstimatedDeliveryAt !== null) {
      return { initialized: false, reason: 'ALREADY_INITIALIZED' };
    }

    const restaurant = await tx.restaurant.findUnique({
      where: { id: lockedOrder.restaurantId },
      select: { id: true, latitude: true, longitude: true, avgPrepTimeMin: true },
    });
    if (!restaurant) {
      return { initialized: false, reason: 'RESTAURANT_NOT_FOUND' };
    }

    try {
      validateCoordinates(restaurant.latitude, restaurant.longitude, 'restaurant');
      validateCoordinates(lockedOrder.deliveryLat, lockedOrder.deliveryLng, 'delivery address');
    } catch (err) {
      if (err?.code === 'MISSING_COORDINATES' || err?.code === 'INVALID_COORDINATES') {
        return { initialized: false, reason: err.code };
      }
      throw err;
    }

    return initializeOrderEtaInTx(tx, {
      order: lockedOrder,
      restaurant,
      now,
    });
  });
}

/**
 * Recalculates and persists the current ETA inside an active MySQL transaction
 * using the order's already-persisted route duration and provenance.
 *
 * Preconditions (CRITICAL):
 * - Caller MUST already hold a `SELECT ... FOR UPDATE` row lock on `orders`
 *   (and follow the canonical lock order: `orders` FIRST).
 * - Because the caller owns the row lock, the final `tx.order.update()` does
 *   not add a redundant conditional guard that could cause false conflicts.
 *
 * Guarantees:
 * - Never makes external HTTP calls.
 * - Never modifies `initialEstimatedDeliveryAt`.
 * - Refuses to write a backward `etaCalculatedAt` timestamp (clock monotonicity guard).
 */
export async function recalculateOrderEtaInTx(
  tx,
  {
    lockedOrder,
    restaurant,
    now = new Date(),
  },
) {
  if (!lockedOrder || !restaurant) {
    return { updated: false, reason: 'MISSING_INPUT' };
  }
  if (
    lockedOrder.status === ORDER_STATUS.PENDING_PAYMENT ||
    isTerminalOrderStatus(lockedOrder.status)
  ) {
    return { updated: false, reason: 'INELIGIBLE_ORDER_STATUS' };
  }

  const calcTime = now instanceof Date ? now : new Date(now);
  if (lockedOrder.etaCalculatedAt) {
    const existingCalcMs = new Date(lockedOrder.etaCalculatedAt).getTime();
    if (calcTime.getTime() < existingCalcMs) {
      return { updated: false, reason: 'CLOCK_BEHIND' };
    }
  }

  let routeDurationSeconds = lockedOrder.routeDurationSeconds;
  let routeSource = lockedOrder.routeSource || ROUTE_SOURCES.HAVERSINE_FALLBACK;
  let isApproximate =
    lockedOrder.routeIsApproximate !== undefined ? Boolean(lockedOrder.routeIsApproximate) : true;
  let fallbackRoute = null;

  if (routeDurationSeconds === null || routeDurationSeconds === undefined) {
    try {
      fallbackRoute = computeFallbackRoute(
        restaurant.latitude,
        restaurant.longitude,
        lockedOrder.deliveryLat,
        lockedOrder.deliveryLng,
      );
      routeDurationSeconds = fallbackRoute.durationSeconds;
      routeSource = fallbackRoute.routeSource;
      isApproximate = true;
    } catch (err) {
      if (err?.code === 'MISSING_COORDINATES' || err?.code === 'INVALID_COORDINATES') {
        return { updated: false, reason: err.code };
      }
      throw err;
    }
  }

  const eta = computeOrderEta({
    status: lockedOrder.status,
    avgPrepTimeMin: restaurant.avgPrepTimeMin,
    preparingAt: lockedOrder.preparingAt ?? null,
    restaurantToCustomerSeconds: routeDurationSeconds,
    riderToRestaurantSeconds: 0,
    routeSource,
    isApproximate,
    now: calcTime,
  });

  const orderUpdate = {
    estimatedDeliveryAt: eta.estimatedDeliveryAt,
    etaCalculatedAt: eta.calculatedAt,
    etaSource: eta.etaSource,
    etaIsApproximate: eta.isApproximate,
  };

  if (fallbackRoute) {
    orderUpdate.routeDistanceMeters = fallbackRoute.distanceMeters;
    orderUpdate.routeDurationSeconds = fallbackRoute.durationSeconds;
    orderUpdate.routeCalculatedAt = eta.calculatedAt;
    orderUpdate.routeSource = fallbackRoute.routeSource;
    orderUpdate.routeIsApproximate = true;
  }

  await tx.order.update({
    where: { id: lockedOrder.id },
    data: orderUpdate,
  });

  await tx.orderEtaHistory.create({
    data: {
      orderId: lockedOrder.id,
      estimatedDeliveryAt: eta.estimatedDeliveryAt,
      etaMinutes: eta.etaMinutes,
      remainingPrepSeconds: eta.remainingPrepSeconds,
      dispatchAllowanceSeconds: eta.dispatchAllowanceSeconds,
      riderToRestaurantSeconds: eta.riderToRestaurantSeconds,
      pickupBufferSeconds: eta.pickupBufferSeconds,
      restaurantToCustomerSeconds: eta.restaurantToCustomerSeconds,
      etaSource: eta.etaSource,
      routeSource: eta.routeSource,
      isApproximate: eta.isApproximate,
      triggerStatus: lockedOrder.status,
      orderVersion: lockedOrder.version,
      isInitial: false,
      calculatedAt: eta.calculatedAt,
    },
  });

  return { updated: true, eta };
}
