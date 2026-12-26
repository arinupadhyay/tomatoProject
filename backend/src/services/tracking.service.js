import { env } from '../config/env.js';
import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { isTerminalOrderStatus } from '../utils/orderStateMachine.js';
import {
  describeEta,
  hasLiveLeg,
  needsEtaRefresh,
  readLiveEta,
  refreshLiveEta,
} from './liveEta.service.js';
import { resolveRestaurantActorAccess } from './order.service.js';
import { getRiderLocation } from './riderLocation.service.js';

export const LOCATION_STATUS = Object.freeze({
  NO_RIDER: 'NO_RIDER', // no rider is on the order now
  FRESH: 'FRESH',
  STALE: 'STALE', // last known position only
  UNKNOWN: 'UNKNOWN', // the rider has no stored position
  UNAVAILABLE: 'UNAVAILABLE', // Redis can't be read right now
});

/** What is known about an order's rider before Redis has been read. */
export const EMPTY_LIVE_DATA = Object.freeze({
  location: null,
  eta: null,
  lastAttemptFailed: false,
  isUnavailable: false,
});

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

const TIMESTAMP_FIELDS = [
  'placedAt',
  'confirmedAt',
  'preparingAt',
  'readyAt',
  'assignedAt',
  'pickedUpAt',
  'deliveredAt',
  'cancelledAt',
];

const toCoordinate = (value) => (value === null ? null : Number(value));

/** Loads what tracking needs in one query. Returns null for an unknown order. */
export async function loadTrackedOrder(orderId) {
  const row = await requirePrisma().order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orderNumber: true,
      status: true,
      customerId: true,
      deliveryLat: true,
      deliveryLng: true,
      routeDurationSeconds: true,
      routeSource: true,
      routeIsApproximate: true,
      ...Object.fromEntries(TIMESTAMP_FIELDS.map((field) => [field, true])),
      restaurant: {
        select: { id: true, name: true, latitude: true, longitude: true, avgPrepTimeMin: true },
      },
      assignments: {
        orderBy: [{ assignedAt: 'desc' }, { createdAt: 'desc' }],
        take: 1,
        select: {
          activeOrderKey: true,
          riderProfile: {
            select: {
              id: true,
              userId: true,
              vehicleType: true,
              activeOrderCount: true,
              user: { select: { fullName: true } },
            },
          },
        },
      },
    },
  });
  if (!row) {
    return null;
  }

  const [assignment] = row.assignments;
  const isActive = Boolean(assignment?.activeOrderKey) && !isTerminalOrderStatus(row.status);
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    customerId: row.customerId,
    timestamps: Object.fromEntries(TIMESTAMP_FIELDS.map((field) => [field, row[field]])),
    restaurant: {
      ...row.restaurant,
      latitude: toCoordinate(row.restaurant.latitude),
      longitude: toCoordinate(row.restaurant.longitude),
    },
    destination: {
      latitude: toCoordinate(row.deliveryLat),
      longitude: toCoordinate(row.deliveryLng),
    },
    routeDurationSeconds: row.routeDurationSeconds,
    routeSource: row.routeSource,
    routeIsApproximate: row.routeIsApproximate,
    // The latest rider may still look up the order after finishing it.
    assignedRiderUserId: assignment?.riderProfile.userId ?? null,
    rider: isActive
      ? {
          id: assignment.riderProfile.id,
          firstName: assignment.riderProfile.user.fullName.trim().split(/\s+/)[0],
          vehicleType: assignment.riderProfile.vehicleType,
          activeOrderCount: assignment.riderProfile.activeOrderCount,
        }
      : null,
  };
}

/** Same rules as GET /api/orders/:id, plus the rider the order is assigned to. */
async function assertCanTrack(order, auth) {
  switch (auth.activeRole) {
    case 'ADMIN':
      return;
    case 'CUSTOMER':
      if (order?.customerId === auth.userId) return;
      break;
    case 'RESTAURANT_OWNER':
      if (order && (await resolveRestaurantActorAccess(requirePrisma(), order.restaurant.id, auth))) {
        return;
      }
      break;
    case 'RIDER':
      if (order?.assignedRiderUserId === auth.userId) return;
      // Same answer for an unknown order and another rider's order, as in delivery.service.js.
      throw new AppError('You have no delivery for this order.', 404, 'DELIVERY_NOT_FOUND');
    default:
  }
  throw new AppError('You do not have permission to access this order.', 403, 'FORBIDDEN');
}

/**
 * Repeats the access decision for someone who is already watching: the account and role checks of
 * authenticate(), then the rules above. Returns false only for a definite refusal. A database
 * error is thrown, because it says nothing about the viewer's access.
 */
export async function canStillTrack(order, auth) {
  const user = await requirePrisma().user.findUnique({
    where: { id: auth.userId },
    select: { isActive: true, roles: { select: { role: true } } },
  });
  if (!user?.isActive || !user.roles.some(({ role }) => role === auth.activeRole)) {
    return false;
  }
  try {
    await assertCanTrack(order, auth);
    return true;
  } catch (err) {
    if (err instanceof AppError && [403, 404].includes(err.statusCode)) {
      return false;
    }
    throw err;
  }
}

/** Returns the order, or throws the 403 or 404 the caller should get. */
export async function authorizeTracking({ orderId, auth }) {
  const order = await loadTrackedOrder(orderId);
  if (!order && auth.activeRole !== 'RIDER') {
    throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }
  await assertCanTrack(order, auth);
  return order;
}

/**
 * A position is fresh for as long as a rider counts as online. Going by the age of the GPS fix
 * also covers a fix that was already old when it arrived.
 */
export function withFreshness(location, now = Date.now()) {
  const ageMs = Math.max(0, now - Date.parse(location.recordedAt));
  return {
    ...location,
    ageSeconds: Math.floor(ageMs / 1000),
    isFresh: ageMs < env.riderLocationTtlSec * 1000,
  };
}

/** Reads the rider's position and ETA from Redis. Without Redis it says so and doesn't throw. */
export async function loadLiveData(order) {
  if (!hasLiveLeg(order)) {
    return EMPTY_LIVE_DATA;
  }
  try {
    const location = await getRiderLocation(order.rider.id);
    return {
      ...(await readLiveEta(order)),
      location: location && withFreshness(location),
      isUnavailable: false,
    };
  } catch {
    return { ...EMPTY_LIVE_DATA, isUnavailable: true };
  }
}

// ---------------------------------------------------------------------------
// What clients see. Every field is chosen here: no phone number, full name, account or profile
// ID, vehicle number or address leaves through tracking.
// ---------------------------------------------------------------------------

export function describeLocation(order, live) {
  if (!hasLiveLeg(order)) {
    return { locationStatus: LOCATION_STATUS.NO_RIDER, location: null };
  }
  const { location } = live;
  if (!location) {
    return {
      locationStatus: live.isUnavailable ? LOCATION_STATUS.UNAVAILABLE : LOCATION_STATUS.UNKNOWN,
      location: null,
    };
  }
  return {
    locationStatus: location.isFresh ? LOCATION_STATUS.FRESH : LOCATION_STATUS.STALE,
    location: {
      latitude: location.latitude,
      longitude: location.longitude,
      heading: location.heading,
      speedKmh: location.speedKmh,
      recordedAt: location.recordedAt,
      ageSeconds: location.ageSeconds,
      isFresh: location.isFresh,
    },
  };
}

export function describeOrder(order) {
  return {
    orderId: order.id,
    status: order.status,
    isLive: !isTerminalOrderStatus(order.status),
    progress: order.timestamps,
    rider: order.rider && {
      firstName: order.rider.firstName,
      vehicleType: order.rider.vehicleType,
    },
  };
}

export function describeTracking(order, live) {
  const { name, latitude, longitude } = order.restaurant;
  return {
    ...describeOrder(order),
    orderNumber: order.orderNumber,
    restaurant: { name, latitude, longitude },
    destination: order.destination,
    ...describeLocation(order, live),
    eta: describeEta(order, live),
    serverTime: new Date().toISOString(),
  };
}

/** GET /api/orders/:id/track. Waits for a due ETA, which the routing timeouts keep short. */
export async function getTracking({ orderId, auth }) {
  const order = await authorizeTracking({ orderId, auth });
  let live = await loadLiveData(order);
  if (needsEtaRefresh(order, live) && (await refreshLiveEta(order, live.location))) {
    live = await loadLiveData(order);
  }
  return describeTracking(order, live);
}
