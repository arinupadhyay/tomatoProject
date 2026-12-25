import { fileURLToPath } from 'node:url';
import '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { ensureOrderEtaInitialized } from '../src/services/eta.service.js';
import { validateCoordinates } from '../src/utils/orderPricing.js';

const INELIGIBLE_STATUSES = ['PENDING_PAYMENT', 'DELIVERED', 'CANCELLED', 'FAILED'];
const DEFAULT_BATCH_SIZE = 50;

/**
 * Operational repair helper for confirmed non-terminal orders missing an initial ETA.
 *
 * - Processes eligible orders in bounded keyset-paginated batches (`id > lastId`).
 * - Excludes PENDING_PAYMENT and terminal statuses (DELIVERED, CANCELLED, FAILED).
 * - Never modifies orders that already have `initialEstimatedDeliveryAt`.
 * - In `dryRun` mode, performs zero database writes and reports eligible vs invalid orders.
 * - Reports invalid-coordinate orders explicitly for operational correction instead of
 *   silently discarding them.
 */
export async function repairMissingOrderEtas({
  prismaClient = null,
  dryRun = false,
  batchSize = DEFAULT_BATCH_SIZE,
  orderIds = null,
  nowFn = () => new Date(),
  logger = console,
} = {}) {
  const prisma = prismaClient || getPrismaClient();
  if (!prisma) {
    throw new Error('Database is not configured.');
  }

  const safeBatchSize = Math.max(1, Math.min(200, Number.parseInt(String(batchSize), 10) || DEFAULT_BATCH_SIZE));
  const summary = {
    dryRun: Boolean(dryRun),
    scanned: 0,
    initialized: 0,
    skipped: 0,
    invalidCoordinates: [],
    failures: [],
  };

  let lastId = null;

  while (true) {
    const idFilter = Array.isArray(orderIds)
      ? { AND: [{ id: { in: orderIds } }, ...(lastId ? [{ id: { gt: lastId } }] : [])] }
      : lastId
        ? { id: { gt: lastId } }
        : {};
    const where = {
      initialEstimatedDeliveryAt: null,
      status: { notIn: INELIGIBLE_STATUSES },
      ...idFilter,
    };

    const batch = await prisma.order.findMany({
      where,
      orderBy: { id: 'asc' },
      take: safeBatchSize,
      select: {
        id: true,
        orderNumber: true,
        status: true,
        deliveryLat: true,
        deliveryLng: true,
        restaurant: {
          select: { id: true, latitude: true, longitude: true },
        },
      },
    });

    if (batch.length === 0) {
      break;
    }

    for (const order of batch) {
      summary.scanned += 1;

      if (dryRun) {
        if (!order.restaurant) {
          summary.skipped += 1;
          continue;
        }
        try {
          validateCoordinates(order.restaurant.latitude, order.restaurant.longitude, 'restaurant');
          validateCoordinates(order.deliveryLat, order.deliveryLng, 'delivery address');
          summary.initialized += 1; // would initialize
        } catch (err) {
          if (err?.code === 'MISSING_COORDINATES' || err?.code === 'INVALID_COORDINATES') {
            summary.invalidCoordinates.push({
              orderId: order.id,
              orderNumber: order.orderNumber,
              status: order.status,
              reason: err.code,
            });
          } else {
            summary.failures.push({
              orderId: order.id,
              orderNumber: order.orderNumber,
              error: String(err?.message || 'Unknown error').slice(0, 200),
            });
          }
        }
        continue;
      }

      try {
        const result = await ensureOrderEtaInitialized({
          orderId: order.id,
          now: nowFn(),
          prismaClient: prisma,
        });

        if (result.initialized) {
          summary.initialized += 1;
        } else if (
          result.reason === 'MISSING_COORDINATES' ||
          result.reason === 'INVALID_COORDINATES'
        ) {
          summary.invalidCoordinates.push({
            orderId: order.id,
            orderNumber: order.orderNumber,
            status: order.status,
            reason: result.reason,
          });
        } else {
          summary.skipped += 1;
        }
      } catch (err) {
        summary.failures.push({
          orderId: order.id,
          orderNumber: order.orderNumber,
          error: String(err?.message || 'Unknown error').slice(0, 200),
        });
      }
    }

    lastId = batch[batch.length - 1].id;
    if (batch.length < safeBatchSize) {
      break;
    }
  }

  logger.log(
    `[RepairMissingOrderETAs] mode=${summary.dryRun ? 'DRY_RUN' : 'APPLY'} scanned=${summary.scanned} ` +
      `${summary.dryRun ? 'wouldInitialize' : 'initialized'}=${summary.initialized} ` +
      `skipped=${summary.skipped} invalidCoordinates=${summary.invalidCoordinates.length} ` +
      `failures=${summary.failures.length}`,
  );

  if (summary.invalidCoordinates.length > 0) {
    logger.warn(
      `[RepairMissingOrderETAs] Orders requiring coordinate correction: ${JSON.stringify(summary.invalidCoordinates)}`,
    );
  }
  if (summary.failures.length > 0) {
    logger.error(
      `[RepairMissingOrderETAs] Orders that failed ETA recovery: ${JSON.stringify(summary.failures)}`,
    );
  }

  return summary;
}

async function runCli() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const batchArg = args.find((a) => a.startsWith('--batch-size='));
  const batchSize = batchArg ? Number.parseInt(batchArg.split('=')[1], 10) : DEFAULT_BATCH_SIZE;

  const connected = await connectMySQL();
  if (!connected) {
    console.error('[RepairMissingOrderETAs] MySQL connection failed.');
    process.exit(1);
  }

  try {
    const result = await repairMissingOrderEtas({ dryRun, batchSize });
    if (result.failures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await disconnectMySQL();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runCli().catch((err) => {
    console.error(`[RepairMissingOrderETAs] Fatal error: ${err?.message || 'Unknown error'}`);
    process.exit(1);
  });
}
