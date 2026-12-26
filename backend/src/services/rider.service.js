import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { updateRiderAndWithdrawOffers } from './dispatch.service.js';
import { clearRiderPresence } from './riderLocation.service.js';

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

function formatRider(rider) {
  return {
    id: rider.id,
    userId: rider.userId,
    vehicleType: rider.vehicleType,
    vehicleNumber: rider.vehicleNumber,
    availability: rider.availability,
    isVerified: rider.isVerified,
    maxCapacity: rider.maxCapacity,
    activeOrderCount: rider.activeOrderCount,
    lastSeenAt: rider.lastSeenAt,
  };
}

/** Returns the user who owns a rider profile, or null when the profile does not exist. */
export async function getRiderOwnerId(riderId) {
  const rider = await requirePrisma().riderProfile.findUnique({
    where: { id: riderId },
    select: { userId: true },
  });
  return rider?.userId ?? null;
}

/** Changes a rider's own availability. SUSPENDED is set and lifted only by an admin. */
export async function updateRiderAvailability({ riderId, availability }) {
  const { rider, withdrawnOffers } = await updateRiderAndWithdrawOffers({
    riderId,
    decide: (current) => {
      if (current.availability === 'SUSPENDED') {
        throw new AppError('This rider account is suspended.', 403, 'RIDER_SUSPENDED');
      }
      if (availability === 'AVAILABLE' && !current.isVerified) {
        throw new AppError(
          'Rider must be verified before becoming available.',
          403,
          'RIDER_NOT_VERIFIED',
        );
      }
      return { availability, lastSeenAt: new Date() };
    },
  });

  // Mid-delivery the location stays useful for tracking. MySQL already excludes the rider from
  // new offers, so a Redis failure here is harmless.
  if (availability === 'OFFLINE' && rider.activeOrderCount === 0) {
    await clearRiderPresence(riderId).catch(() => {});
  }
  return { rider: formatRider(rider), withdrawnOffers };
}

/** Admin-only rider verification. Deliveries already accepted stay with a suspended rider. */
export async function verifyRider({ riderId, action }) {
  const { rider, withdrawnOffers } = await updateRiderAndWithdrawOffers({
    riderId,
    decide: (current) => {
      const isSuspended = current.availability === 'SUSPENDED';
      if (action === 'APPROVE') {
        if (current.isVerified && !isSuspended) {
          throw new AppError('Rider is already verified.', 409, 'INVALID_VERIFICATION_TRANSITION');
        }
        return { isVerified: true, ...(isSuspended ? { availability: 'OFFLINE' } : {}) };
      }
      if (isSuspended) {
        throw new AppError('Rider is already suspended.', 409, 'INVALID_VERIFICATION_TRANSITION');
      }
      return { isVerified: false, availability: 'SUSPENDED' };
    },
  });
  return { rider: formatRider(rider), withdrawnOffers };
}
