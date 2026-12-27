import { env } from '../config/env.js';
import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import {
  ORDER_STATUS,
  assertOrderTransition,
  isTerminalOrderStatus,
} from '../utils/orderStateMachine.js';
import { syncOrderEtaAfterTransitionInTx } from './eta.service.js';
import { findNearbyRiders, isRiderLocationFresh } from './riderLocation.service.js';
import { publishOrderChange } from './trackingEvents.service.js';

/**
 * Lock order used by everything that touches an offer or assignment:
 *   orders -> payments (cancellation only) -> rider_profiles -> delivery_offers -> delivery_assignments
 *
 * Rejecting and expiring an offer lock the rider too. Changing an offer's status makes MySQL take
 * a shared lock on its rider through the foreign key, so skipping that step would break the order.
 */

// READ COMMITTED: reads made after a row lock see the latest commits, and counting a rider's
// offers takes no gap locks that could deadlock with offers to other riders.
const DISPATCH_TX_OPTIONS = { isolationLevel: 'ReadCommitted', maxWait: 5_000, timeout: 15_000 };
/** For cancellations, which call releaseDispatchInTx in their own transaction. */
export const RELEASE_TX_OPTIONS = { isolationLevel: 'ReadCommitted' };
const DEADLOCK_MAX_ATTEMPTS = 3;
const DEADLOCK_BASE_DELAY_MS = 25;
const WITHDRAW_MAX_ATTEMPTS = 5;

const ACTIVE_ASSIGNMENT = { activeOrderKey: { not: null } };

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

/** Conflicts where MySQL has already rolled the whole transaction back. */
function isDeadlock(err) {
  return err?.code === 'P2034' || (err?.code === 'P2010' && String(err?.meta?.code) === '1213');
}

export async function runDispatchTransaction(work) {
  const prisma = requirePrisma();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(work, DISPATCH_TX_OPTIONS);
    } catch (err) {
      if (!isDeadlock(err) || attempt >= DEADLOCK_MAX_ATTEMPTS) {
        throw err;
      }
    }
    await new Promise((resolve) =>
      setTimeout(resolve, DEADLOCK_BASE_DELAY_MS * attempt * (1 + Math.random())),
    );
  }
}

export async function lockOrder(tx, orderId) {
  const rows = await tx.$queryRaw`
    SELECT id, status, version
    FROM orders
    WHERE id = ${orderId}
    FOR UPDATE
  `;
  return rows[0] || null;
}

/** For background work: returns null at once when another worker or request holds the order. */
async function lockOrderIfFree(tx, orderId) {
  const rows = await tx.$queryRaw`
    SELECT id, status, version
    FROM orders
    WHERE id = ${orderId}
    FOR UPDATE SKIP LOCKED
  `;
  return rows[0] || null;
}

export async function lockRider(tx, riderId) {
  const rows = await tx.$queryRaw`
    SELECT id, userId, availability, isVerified, activeOrderCount, maxCapacity
    FROM rider_profiles
    WHERE id = ${riderId}
    FOR UPDATE
  `;
  // $queryRaw may return TINYINT(1) as a number.
  return rows[0] ? { ...rows[0], isVerified: Boolean(Number(rows[0].isVerified)) } : null;
}

async function lockOffer(tx, offerId) {
  const rows = await tx.$queryRaw`
    SELECT id, orderId, riderProfileId, status, expiresAt
    FROM delivery_offers
    WHERE id = ${offerId}
    FOR UPDATE
  `;
  return rows[0] || null;
}

/** Closes a locked PENDING offer. Clearing activeOrderKey lets the order be offered again. */
async function closeOfferInTx(tx, offerId, { status, now, rejectionReason = null }) {
  const closed = await tx.deliveryOffer.updateMany({
    where: { id: offerId, status: 'PENDING' },
    data: { status, activeOrderKey: null, respondedAt: now, rejectionReason },
  });
  if (closed.count !== 1) {
    throw new AppError('This offer is no longer open.', 409, 'OFFER_NOT_PENDING');
  }
}

/** Applies one legal status change to an order the caller has locked. */
export async function transitionLockedOrderInTx(tx, lockedOrder, targetStatus, { data = {}, history }) {
  assertOrderTransition(lockedOrder.status, targetStatus);
  const updated = await tx.order.updateMany({
    where: { id: lockedOrder.id, version: lockedOrder.version, status: lockedOrder.status },
    data: { ...data, status: targetStatus, version: { increment: 1 } },
  });
  if (updated.count !== 1) {
    throw new AppError('Order state changed concurrently; please retry.', 409, 'ORDER_CONFLICT');
  }
  await tx.orderStatusHistory.create({
    data: {
      orderId: lockedOrder.id,
      fromStatus: lockedOrder.status,
      toStatus: targetStatus,
      ...history,
    },
  });
  // A finished order has no delivery time left to estimate.
  if (!isTerminalOrderStatus(targetStatus)) {
    await syncOrderEtaAfterTransitionInTx(tx, { orderId: lockedOrder.id });
  }
}

/**
 * Rolls the caller's transaction back unless the rider's stored count equals the number of
 * assignments that are really active. Needs the rider lock and READ COMMITTED: an older snapshot
 * could miss an assignment that was committed while waiting for the lock.
 */
async function assertRiderCapacityInTx(tx, riderId) {
  const [row] = await tx.$queryRaw`
    SELECT r.activeOrderCount AS storedCount,
           (SELECT COUNT(*)
            FROM delivery_assignments a
            WHERE a.riderProfileId = r.id AND a.activeOrderKey IS NOT NULL) AS activeCount
    FROM rider_profiles r
    WHERE r.id = ${riderId}
  `;
  if (Number(row.storedCount) !== Number(row.activeCount)) {
    throw capacityInconsistent(riderId, `count would be ${row.storedCount}, active is ${row.activeCount}`);
  }
}

function capacityInconsistent(riderId, detail) {
  console.error(
    `[Dispatch] Capacity mismatch for rider ${riderId}: ${detail}. Rolled back. Correct ` +
      'rider_profiles.activeOrderCount to the number of active delivery_assignments, then retry.',
  );
  return new AppError(
    "The rider's active order count does not match their active deliveries. Nothing was changed; " +
      'please contact support.',
    500,
    'RIDER_CAPACITY_INCONSISTENT',
  );
}

/**
 * Ends an active assignment and gives back its one capacity slot. The only place that lowers
 * activeOrderCount, and it can't run twice for one assignment: the first run clears
 * activeOrderKey. The caller must hold the order lock, then the rider lock.
 */
export async function closeAssignmentInTx(tx, assignment, data) {
  const closed = await tx.deliveryAssignment.updateMany({
    where: { id: assignment.id, activeOrderKey: assignment.orderId },
    data: { ...data, activeOrderKey: null },
  });
  if (closed.count !== 1) {
    throw new AppError('This delivery is no longer active.', 409, 'ASSIGNMENT_NOT_ACTIVE');
  }
  const released = await tx.$executeRaw`
    UPDATE rider_profiles
    SET activeOrderCount = activeOrderCount - 1, updatedAt = ${new Date()}
    WHERE id = ${assignment.riderProfileId} AND activeOrderCount > 0
  `;
  if (released !== 1) {
    throw capacityInconsistent(assignment.riderProfileId, 'no slot to release');
  }
  await assertRiderCapacityInTx(tx, assignment.riderProfileId);
}

// ---------------------------------------------------------------------------
// Creating offers
// ---------------------------------------------------------------------------

async function beginRiderSearch(orderId) {
  const started = await runDispatchTransaction(async (tx) => {
    const order = await lockOrderIfFree(tx, orderId);
    if (order?.status !== ORDER_STATUS.READY_FOR_PICKUP) {
      return false;
    }
    await transitionLockedOrderInTx(tx, order, ORDER_STATUS.SEARCHING_RIDER, {
      history: { actorRole: 'SYSTEM', reason: 'Searching for a delivery partner' },
    });
    return true;
  });
  if (started) {
    void publishOrderChange(orderId);
  }
}

/** Keeps the riders MySQL currently considers eligible, in the order given (nearest first). */
async function filterEligibleRiders(candidates, orderId) {
  if (candidates.length === 0) {
    return [];
  }
  const riders = await requirePrisma().riderProfile.findMany({
    where: {
      id: { in: candidates.map((candidate) => candidate.riderId) },
      isVerified: true,
      availability: 'AVAILABLE',
      user: { isActive: true },
      offers: { none: { orderId } },
    },
    select: {
      id: true,
      activeOrderCount: true,
      maxCapacity: true,
      _count: { select: { offers: { where: { status: 'PENDING' } } } },
    },
  });
  const withRoom = new Set(
    riders
      .filter((rider) => rider.activeOrderCount + rider._count.offers < rider.maxCapacity)
      .map((rider) => rider.id),
  );
  return candidates.filter((candidate) => withRoom.has(candidate.riderId));
}

/**
 * Offers the order to one rider, re-checking everything under the order and rider locks.
 * Returns 'OFFERED', 'RIDER_INELIGIBLE' (try the next rider) or 'ORDER_UNAVAILABLE' (stop).
 */
async function offerOrderToRider({ orderId, riderId, distanceMeters }) {
  try {
    return await runDispatchTransaction(async (tx) => {
      const order = await lockOrderIfFree(tx, orderId);
      if (!order || order.status !== ORDER_STATUS.SEARCHING_RIDER) {
        return { outcome: 'ORDER_UNAVAILABLE' };
      }
      const reserved =
        (await tx.deliveryOffer.count({ where: { activeOrderKey: orderId } })) +
        (await tx.deliveryAssignment.count({ where: { activeOrderKey: orderId } }));
      if (reserved > 0) {
        return { outcome: 'ORDER_UNAVAILABLE' };
      }

      const rider = await lockRider(tx, riderId);
      if (!rider || !rider.isVerified || rider.availability !== 'AVAILABLE') {
        return { outcome: 'RIDER_INELIGIBLE' };
      }
      // Open offers count towards capacity, so a rider's last slot is never offered twice.
      const pendingOffers = await tx.deliveryOffer.count({
        where: { riderProfileId: riderId, status: 'PENDING' },
      });
      if (rider.activeOrderCount + pendingOffers >= rider.maxCapacity) {
        return { outcome: 'RIDER_INELIGIBLE' };
      }
      const earlierOffers = await tx.deliveryOffer.findMany({
        where: { orderId },
        select: { riderProfileId: true },
      });
      if (earlierOffers.some((offer) => offer.riderProfileId === riderId)) {
        return { outcome: 'RIDER_INELIGIBLE' };
      }

      const offeredAt = new Date();
      const offer = await tx.deliveryOffer.create({
        data: {
          orderId,
          riderProfileId: riderId,
          activeOrderKey: orderId,
          attemptNumber: earlierOffers.length + 1,
          distanceMeters,
          offeredAt,
          expiresAt: new Date(offeredAt.getTime() + env.dispatchOfferTimeoutSec * 1000),
        },
      });
      return { outcome: 'OFFERED', offer };
    });
  } catch (err) {
    // The unique activeOrderKey is the last line of defence against a second open offer.
    if (err?.code === 'P2002') {
      return { outcome: 'ORDER_UNAVAILABLE' };
    }
    throw err;
  }
}

/**
 * Offers a ready order to the nearest eligible rider, widening the radius step by step when
 * nobody inside it qualifies. Safe to repeat and to run in parallel: all state is in MySQL.
 */
export async function dispatchOrder(orderId) {
  await beginRiderSearch(orderId);

  const order = await requirePrisma().order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      restaurant: { select: { latitude: true, longitude: true } },
      offers: { where: { status: 'PENDING' }, select: { id: true } },
    },
  });
  if (!order || order.status !== ORDER_STATUS.SEARCHING_RIDER || order.offers.length > 0) {
    return { status: 'SKIPPED', orderId };
  }

  const { dispatchInitialRadiusM, dispatchMaxRadiusM, dispatchRadiusStepM } = env;
  const considered = new Set();
  for (
    let radiusMeters = dispatchInitialRadiusM;
    ;
    radiusMeters = Math.min(radiusMeters + dispatchRadiusStepM, dispatchMaxRadiusM)
  ) {
    const nearby = await findNearbyRiders({
      latitude: order.restaurant.latitude,
      longitude: order.restaurant.longitude,
      radiusMeters,
    });
    const candidates = nearby.filter((rider) => !considered.has(rider.riderId));
    candidates.forEach((rider) => considered.add(rider.riderId));

    for (const candidate of await filterEligibleRiders(candidates, orderId)) {
      const { outcome, offer } = await offerOrderToRider({ orderId, ...candidate });
      if (outcome === 'OFFERED') {
        return { status: 'OFFERED', orderId, offer, radiusMeters };
      }
      if (outcome === 'ORDER_UNAVAILABLE') {
        return { status: 'SKIPPED', orderId };
      }
    }
    if (radiusMeters >= dispatchMaxRadiusM) {
      return { status: 'NO_ELIGIBLE_RIDER', orderId };
    }
  }
}

/** Expires one overdue offer. Returns false when it was already closed or its order is busy. */
export async function expireOffer({ offerId, orderId, riderProfileId }) {
  return runDispatchTransaction(async (tx) => {
    if (!(await lockOrderIfFree(tx, orderId))) {
      return false;
    }
    await lockRider(tx, riderProfileId);
    const offer = await lockOffer(tx, offerId);
    const now = new Date();
    if (offer?.status !== 'PENDING' || offer.expiresAt > now) {
      return false;
    }
    await closeOfferInTx(tx, offerId, { status: 'EXPIRED', now });
    return true;
  });
}

// ---------------------------------------------------------------------------
// Rider responses
// ---------------------------------------------------------------------------

const PICKUP_SELECT = {
  id: true,
  name: true,
  phone: true,
  addressLine: true,
  city: true,
  latitude: true,
  longitude: true,
};

function formatPickup(restaurant) {
  return {
    ...restaurant,
    latitude: Number(restaurant.latitude),
    longitude: Number(restaurant.longitude),
  };
}

/**
 * A rider's own offers: the open ones unless another status, or ALL, is asked for. An offer whose
 * time is up counts as EXPIRED even before the worker has closed it, as in acceptOffer. The
 * customer's address is only shared once an offer is accepted.
 */
export async function listRiderOffers({ riderId, status = 'PENDING', page = 1, limit = 20 }) {
  const prisma = requirePrisma();
  const now = new Date();
  const statusFilter = {
    ALL: {},
    PENDING: { status: 'PENDING', expiresAt: { gt: now } },
    EXPIRED: { OR: [{ status: 'EXPIRED' }, { status: 'PENDING', expiresAt: { lte: now } }] },
  }[status] ?? { status };
  const where = { riderProfileId: riderId, ...statusFilter };
  // Open offers: the one that runs out first. Past offers: the latest first.
  const direction = status === 'PENDING' ? 'asc' : 'desc';

  const [total, offers] = await Promise.all([
    prisma.deliveryOffer.count({ where }),
    prisma.deliveryOffer.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: [{ offeredAt: direction }, { id: direction }],
      include: {
        order: { select: { orderNumber: true, restaurant: { select: PICKUP_SELECT } } },
      },
    }),
  ]);
  return {
    offers: offers.map((offer) => {
      const isPending = offer.status === 'PENDING';
      const isActionable = isPending && offer.expiresAt > now;
      return {
        id: offer.id,
        orderId: offer.orderId,
        orderNumber: offer.order.orderNumber,
        status: isPending && !isActionable ? 'EXPIRED' : offer.status,
        isActionable,
        distanceMeters: offer.distanceMeters,
        offeredAt: offer.offeredAt,
        expiresAt: offer.expiresAt,
        respondedAt: offer.respondedAt,
        pickup: formatPickup(offer.order.restaurant),
      };
    }),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

async function findOwnOffer(riderId, offerId) {
  const offer = await requirePrisma().deliveryOffer.findUnique({
    where: { id: offerId },
    select: { id: true, orderId: true, riderProfileId: true, status: true },
  });
  // Same answer for another rider's offer, so offer IDs can't be probed.
  if (!offer || offer.riderProfileId !== riderId) {
    throw new AppError('Offer not found.', 404, 'OFFER_NOT_FOUND');
  }
  return offer;
}

/**
 * What the assigned rider sees. Callers must have checked that the assignment is theirs.
 *
 * The phone number is the one saved with the delivery address, and is only there while this
 * assignment is active: activeOrderKey is cleared when it is delivered, cancelled or reassigned.
 */
export async function getAssignmentView(assignmentId) {
  const assignment = await requirePrisma().deliveryAssignment.findUnique({
    where: { id: assignmentId },
    include: {
      order: {
        include: {
          restaurant: { select: PICKUP_SELECT },
          deliveryAddress: { select: { phone: true } },
        },
      },
    },
  });
  const { order } = assignment;
  return {
    assignment: {
      id: assignment.id,
      orderId: assignment.orderId,
      riderProfileId: assignment.riderProfileId,
      acceptedOfferId: assignment.acceptedOfferId,
      status: assignment.status,
      assignedAt: assignment.assignedAt,
      pickedUpAt: assignment.pickedUpAt,
      deliveredAt: assignment.deliveredAt,
    },
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      totalAmount: order.totalAmount.toFixed(2),
      notes: order.notes,
      pickup: formatPickup(order.restaurant),
      dropoff: {
        address: order.deliveryAddressSnapshot,
        phone: assignment.activeOrderKey ? (order.deliveryAddress?.phone ?? null) : null,
        latitude: Number(order.deliveryLat),
        longitude: Number(order.deliveryLng),
      },
    },
  };
}

/**
 * Accepts an offer and assigns the order in one transaction. Repeating a successful accept
 * returns the same assignment, so a rider app can safely retry after a lost response.
 */
export async function acceptOffer({ riderId, offerId, actorUserId }) {
  const ownOffer = await findOwnOffer(riderId, offerId);
  // Checked before the transaction so a slow Redis never extends the row locks.
  if (ownOffer.status === 'PENDING' && !(await isRiderLocationFresh(riderId))) {
    throw new AppError(
      'Rider is offline. Send a location update first.',
      409,
      'RIDER_OFFLINE',
    );
  }

  let result;
  try {
    result = await runDispatchTransaction(async (tx) => {
      const order = await lockOrder(tx, ownOffer.orderId);
      const rider = await lockRider(tx, riderId);
      const offer = await lockOffer(tx, offerId);
      const now = new Date();

      if (offer.status === 'ACCEPTED') {
        const existing = await tx.deliveryAssignment.findFirst({
          where: { acceptedOfferId: offerId, ...ACTIVE_ASSIGNMENT },
          select: { id: true },
        });
        if (existing) {
          return { assignmentId: existing.id, alreadyAccepted: true };
        }
      }
      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expiresAt <= now)) {
        throw new AppError('This offer has expired.', 409, 'OFFER_EXPIRED');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError('This offer is no longer open.', 409, 'OFFER_NOT_PENDING');
      }
      if (order.status !== ORDER_STATUS.SEARCHING_RIDER) {
        throw new AppError('This order is no longer waiting for a rider.', 409, 'ORDER_NOT_AVAILABLE');
      }
      if (!rider.isVerified) {
        throw new AppError('Rider is not verified.', 403, 'RIDER_NOT_VERIFIED');
      }
      if (rider.availability !== 'AVAILABLE') {
        throw new AppError('Rider is not available.', 409, 'RIDER_NOT_AVAILABLE');
      }

      const reservedSlot = await tx.$executeRaw`
        UPDATE rider_profiles
        SET activeOrderCount = activeOrderCount + 1, updatedAt = ${now}
        WHERE id = ${riderId} AND activeOrderCount < maxCapacity
      `;
      if (reservedSlot !== 1) {
        throw new AppError('Rider is already at full capacity.', 409, 'RIDER_AT_CAPACITY');
      }

      await closeOfferInTx(tx, offerId, { status: 'ACCEPTED', now });
      const assignment = await tx.deliveryAssignment.create({
        data: {
          orderId: order.id,
          riderProfileId: riderId,
          acceptedOfferId: offerId,
          activeOrderKey: order.id,
          assignedAt: now,
        },
      });
      await assertRiderCapacityInTx(tx, riderId);
      await transitionLockedOrderInTx(tx, order, ORDER_STATUS.RIDER_ASSIGNED, {
        data: { assignedAt: now },
        history: {
          actorUserId,
          actorRole: 'RIDER',
          reason: 'Delivery partner accepted the order',
          metadataJson: { riderProfileId: riderId, offerId, assignmentId: assignment.id },
        },
      });
      return { assignmentId: assignment.id, alreadyAccepted: false };
    });
  } catch (err) {
    if (err?.code === 'P2002') {
      throw new AppError('This order already has a rider.', 409, 'ORDER_ALREADY_ASSIGNED');
    }
    throw err;
  }

  if (!result.alreadyAccepted) {
    void publishOrderChange(ownOffer.orderId);
  }
  return {
    alreadyAccepted: result.alreadyAccepted,
    ...(await getAssignmentView(result.assignmentId)),
  };
}

/** Rejects an offer so the order can go to the next rider. Repeating it changes nothing. */
export async function rejectOffer({ riderId, offerId, reason = null }) {
  const ownOffer = await findOwnOffer(riderId, offerId);
  await runDispatchTransaction(async (tx) => {
    await lockOrder(tx, ownOffer.orderId);
    await lockRider(tx, riderId);
    const offer = await lockOffer(tx, offerId);
    if (offer.status !== 'REJECTED') {
      await closeOfferInTx(tx, offerId, {
        status: 'REJECTED',
        now: new Date(),
        rejectionReason: reason,
      });
    }
  });
  return { offer: { id: offerId, orderId: ownOffer.orderId, status: 'REJECTED' } };
}

// ---------------------------------------------------------------------------
// Riders who stop taking orders
// ---------------------------------------------------------------------------

/**
 * Updates a rider with whatever `decide(lockedRider)` returns and, if that leaves them not
 * AVAILABLE, withdraws their open offers in the same transaction. Accepted deliveries stay.
 *
 * Orders are locked before riders, so the offers have to be looked up first and checked again
 * under the rider lock, which blocks new ones. If one appeared in between, it starts over.
 */
export async function updateRiderAndWithdrawOffers({ riderId, decide }) {
  const findOpenOffers = (tx) =>
    tx.deliveryOffer.findMany({
      where: { riderProfileId: riderId, status: 'PENDING' },
      select: { id: true, orderId: true },
    });

  for (let attempt = 1; attempt <= WITHDRAW_MAX_ATTEMPTS; attempt += 1) {
    const result = await runDispatchTransaction(async (tx) => {
      const orderIds = (await findOpenOffers(tx)).map((offer) => offer.orderId).sort();
      for (const orderId of orderIds) {
        await lockOrder(tx, orderId);
      }
      const rider = await lockRider(tx, riderId);
      if (!rider) {
        throw new AppError('Rider not found.', 404, 'RIDER_NOT_FOUND');
      }
      const offers = await findOpenOffers(tx);
      if (offers.some((offer) => !orderIds.includes(offer.orderId))) {
        return null;
      }

      const updated = await tx.riderProfile.update({ where: { id: riderId }, data: decide(rider) });
      if (updated.availability === 'AVAILABLE') {
        return { rider: updated, withdrawnOffers: 0 };
      }
      for (const offer of offers) {
        await closeOfferInTx(tx, offer.id, {
          status: 'CANCELLED',
          now: new Date(),
          rejectionReason: `Rider became ${updated.availability}.`,
        });
      }
      return { rider: updated, withdrawnOffers: offers.length };
    });
    if (result) {
      return result;
    }
  }
  throw new AppError('Rider is being offered orders right now; please retry.', 409, 'RIDER_BUSY');
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

/**
 * Releases the open offer or active assignment of an order that is being cancelled or failed,
 * and gives the rider's capacity back, in the caller's transaction.
 *
 * Preconditions: the caller holds the `orders` row lock, which every offer and assignment change
 * needs, so the reads below are complete. The transaction is READ COMMITTED (see
 * assertRiderCapacityInTx). A capacity mismatch fails the whole cancellation.
 */
export async function releaseDispatchInTx(tx, { orderId, targetStatus, reason, now = new Date() }) {
  if (!isTerminalOrderStatus(targetStatus)) {
    throw new AppError('Only a closed order can release its rider.', 500, 'INVALID_DISPATCH_RELEASE');
  }
  const offers = await tx.deliveryOffer.findMany({
    where: { activeOrderKey: orderId },
    select: { id: true, riderProfileId: true },
  });
  const assignments = await tx.deliveryAssignment.findMany({
    where: { activeOrderKey: orderId },
    select: { id: true, orderId: true, riderProfileId: true },
  });

  const riderIds = new Set([...offers, ...assignments].map((row) => row.riderProfileId));
  for (const riderId of [...riderIds].sort()) {
    await lockRider(tx, riderId);
  }

  for (const offer of offers) {
    await closeOfferInTx(tx, offer.id, { status: 'CANCELLED', now });
  }
  for (const assignment of assignments) {
    await closeAssignmentInTx(tx, assignment, {
      status: targetStatus === ORDER_STATUS.FAILED ? 'FAILED' : 'CANCELLED',
      cancelledAt: now,
      cancellationReason: reason,
    });
  }
  return { releasedOffers: offers.length, releasedAssignments: assignments.length };
}
