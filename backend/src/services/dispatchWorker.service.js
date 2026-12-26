import { env } from '../config/env.js';
import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { ORDER_STATUS } from '../utils/orderStateMachine.js';
import { dispatchOrder, expireOffer } from './dispatch.service.js';

const runningWorkers = new Set();

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

/**
 * Yields every matching row, oldest first, one page at a time. Paging by position rather than
 * always reading the first page keeps orders that no rider can take from hiding newer ones.
 */
async function* pageThrough(findPage, batchSize) {
  let last = null;
  for (;;) {
    const page = await findPage(last);
    yield* page;
    if (page.length < batchSize) {
      return;
    }
    last = page[page.length - 1];
  }
}

function overdueOffers(now, batchSize) {
  return pageThrough(
    (last) =>
      requirePrisma().deliveryOffer.findMany({
        where: {
          status: 'PENDING',
          expiresAt: { lte: now },
          ...(last
            ? {
                OR: [
                  { expiresAt: { gt: last.expiresAt } },
                  { expiresAt: last.expiresAt, id: { gt: last.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
        select: { id: true, orderId: true, riderProfileId: true, expiresAt: true },
      }),
    batchSize,
  );
}

function ordersWithoutOffer(status, batchSize) {
  return pageThrough(
    (last) =>
      requirePrisma().order.findMany({
        where: {
          status,
          offers: { none: { status: 'PENDING' } },
          ...(last
            ? {
                OR: [
                  { createdAt: { gt: last.createdAt } },
                  { createdAt: last.createdAt, id: { gt: last.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
        select: { id: true, createdAt: true },
      }),
    batchSize,
  );
}

/**
 * One full pass: closes overdue offers, then looks for a rider for every order that is ready or
 * still searching. All work is found by querying MySQL, so nothing is lost in a restart, and a
 * failure on one order leaves it for the next pass.
 */
export async function processDispatchBatch({
  batchSize = env.dispatchBatchSize,
  shouldStop = () => false,
} = {}) {
  const summary = { expiredOffers: 0, offered: 0, noEligibleRider: 0, errors: [] };

  for await (const offer of overdueOffers(new Date(), batchSize)) {
    if (shouldStop()) {
      return summary;
    }
    try {
      const expired = await expireOffer({
        offerId: offer.id,
        orderId: offer.orderId,
        riderProfileId: offer.riderProfileId,
      });
      summary.expiredOffers += expired ? 1 : 0;
    } catch (err) {
      summary.errors.push({ offerId: offer.id, error: err });
    }
  }

  // Newly ready orders come first, so a long queue of waiting orders can't delay them.
  for (const status of [ORDER_STATUS.READY_FOR_PICKUP, ORDER_STATUS.SEARCHING_RIDER]) {
    for await (const { id: orderId } of ordersWithoutOffer(status, batchSize)) {
      if (shouldStop()) {
        return summary;
      }
      try {
        const result = await dispatchOrder(orderId);
        summary.offered += result.status === 'OFFERED' ? 1 : 0;
        summary.noEligibleRider += result.status === 'NO_ELIGIBLE_RIDER' ? 1 : 0;
      } catch (err) {
        summary.errors.push({ orderId, error: err });
      }
    }
  }
  return summary;
}

/**
 * Asks the dispatch workers in this process to run now instead of at the next poll. Only a
 * speed-up: without it, or in another process, polling still finds the order.
 */
export function wakeDispatchWorker() {
  for (const worker of runningWorkers) {
    void worker.triggerOnce();
  }
}

/**
 * Background polling loop, started and stopped by the server lifecycle in server.js. Several
 * instances may run at once: SKIP LOCKED on the order row keeps them off the same order.
 */
export function startDispatchWorker({
  intervalMs = env.dispatchPollIntervalMs,
  batchSize = env.dispatchBatchSize,
  onError = null,
} = {}) {
  let stopped = false;
  let rerunRequested = false;
  let inFlightPromise = null;

  const reportError = (err) => {
    if (typeof onError === 'function') {
      onError(err);
    } else {
      console.error(`[DispatchWorker] ${err?.message || 'Unknown error'}`);
    }
  };

  const runPasses = async () => {
    do {
      rerunRequested = false;
      try {
        const { errors } = await processDispatchBatch({ batchSize, shouldStop: () => stopped });
        if (errors.length > 0) {
          const { orderId, offerId, error } = errors[0];
          reportError(
            new Error(
              `${errors.length} item(s) failed and will be retried. First: ` +
                `${orderId ? `order ${orderId}` : `offer ${offerId}`}: ${error?.message}`,
            ),
          );
        }
      } catch (err) {
        reportError(err);
      }
    } while (rerunRequested && !stopped);
    inFlightPromise = null;
  };

  const triggerOnce = () => {
    if (stopped) {
      return Promise.resolve();
    }
    if (inFlightPromise) {
      // The current pass may already be past the order that caused this call.
      rerunRequested = true;
    } else {
      inFlightPromise = runPasses();
    }
    return inFlightPromise;
  };

  const timer = setInterval(() => {
    if (!inFlightPromise) {
      void triggerOnce();
    }
  }, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  const worker = {
    isRunning: () => !stopped,
    triggerOnce,
    stop: async () => {
      stopped = true;
      runningWorkers.delete(worker);
      clearInterval(timer);
      if (inFlightPromise) {
        await inFlightPromise;
      }
    },
  };
  runningWorkers.add(worker);
  return worker;
}
