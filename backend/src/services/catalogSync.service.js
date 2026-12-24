import mongoose from 'mongoose';
import { getPrismaClient } from '../config/mysql.js';
import { RestaurantCatalog } from '../models/index.js';

/**
 * Computes fail-closed discovery eligibility from authoritative MySQL state.
 * A restaurant is discoverable ONLY when approved AND active.
 */
export function isRestaurantDiscoverable(restaurant) {
  return Boolean(
    restaurant &&
      restaurant.verificationStatus === 'APPROVED' &&
      restaurant.isActive === true,
  );
}

/**
 * Idempotently syncs a restaurant's authoritative MySQL state into MongoDB's
 * RestaurantCatalog collection.
 *
 * Isolation guarantee:
 * - Never blocks MySQL writes or fakes success when MongoDB is unavailable.
 * - Records PENDING / FAILED / SYNCED state on the MySQL Restaurant row so
 *   failed synchronizations can be retried later without extra infrastructure.
 */
export async function syncRestaurantCatalog(restaurant) {
  const prisma = getPrismaClient();
  if (!prisma || !restaurant) {
    return { synced: false, status: 'PENDING', reason: 'Missing database client or restaurant.' };
  }

  if (mongoose.connection.readyState !== 1) {
    await prisma.restaurant
      .update({
        where: { id: restaurant.id },
        data: {
          catalogSyncStatus: 'PENDING',
          catalogSyncError: 'MongoDB is not connected; catalog sync deferred.',
        },
      })
      .catch(() => {});

    return {
      synced: false,
      status: 'PENDING',
      reason: 'MongoDB is not connected; catalog sync deferred.',
    };
  }

  const discoverable = isRestaurantDiscoverable(restaurant);
  const effectiveOpen = discoverable && Boolean(restaurant.isOpen);

  try {
    const catalog = await RestaurantCatalog.findOneAndUpdate(
      { restaurantId: restaurant.id },
      {
        $set: {
          restaurantId: restaurant.id,
          name: restaurant.name,
          slug: restaurant.slug,
          city: restaurant.city,
          location: {
            type: 'Point',
            coordinates: [Number(restaurant.longitude), Number(restaurant.latitude)],
          },
          avgPrepTimeMin: restaurant.avgPrepTimeMin,
          verificationStatus: restaurant.verificationStatus,
          isDiscoverable: discoverable,
          isOpen: effectiveOpen,
          temporaryClosedUntil: restaurant.temporaryClosedUntil || null,
          mysqlSyncedAt: new Date(),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    await prisma.restaurant.update({
      where: { id: restaurant.id },
      data: {
        mongoCatalogId: String(catalog._id),
        catalogSyncStatus: 'SYNCED',
        catalogSyncAttempts: { increment: 1 },
        catalogSyncError: null,
        catalogSyncedAt: new Date(),
      },
    });

    return { synced: true, status: 'SYNCED', catalogId: String(catalog._id) };
  } catch (error) {
    const safeError = `${error.name || 'SyncError'}`.slice(0, 250);
    await prisma.restaurant
      .update({
        where: { id: restaurant.id },
        data: {
          catalogSyncStatus: 'FAILED',
          catalogSyncAttempts: { increment: 1 },
          catalogSyncError: safeError,
        },
      })
      .catch(() => {});

    return { synced: false, status: 'FAILED', reason: safeError };
  }
}

/**
 * Reconciliation helper to retry any PENDING or FAILED catalog syncs
 * once MongoDB connectivity is available.
 */
export async function retryPendingCatalogSyncs(limit = 50) {
  const prisma = getPrismaClient();
  if (!prisma || mongoose.connection.readyState !== 1) {
    return { attempted: 0, synced: 0, failed: 0 };
  }

  const pending = await prisma.restaurant.findMany({
    where: { catalogSyncStatus: { in: ['PENDING', 'FAILED'] } },
    orderBy: { updatedAt: 'asc' },
    take: limit,
  });

  let synced = 0;
  let failed = 0;

  for (const restaurant of pending) {
    const res = await syncRestaurantCatalog(restaurant);
    if (res.synced) synced += 1;
    else failed += 1;
  }

  return { attempted: pending.length, synced, failed };
}
