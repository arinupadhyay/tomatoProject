import { env } from '../config/env.js';
import { getPrismaClient } from '../config/mysql.js';
import { RoutingError } from '../routing/routingProvider.interface.js';
import { AppError } from '../utils/AppError.js';
import { ORDER_STATUS, isTerminalOrderStatus } from '../utils/orderStateMachine.js';
import { computeOrderEta, coordsMatch6dp } from './eta.service.js';
import { computeRoute } from './routing.service.js';
import { publishOrderChange } from './trackingEvents.service.js';

const DEFAULT_BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_LAST_ERROR_LENGTH = 255;

function requirePrisma(prismaClient) {
  const prisma = prismaClient || getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

/**
 * Redacts configured provider secrets and truncates to order_routing_jobs.lastError VarChar(255).
 */
function sanitizeJobError(rawMessage) {
  let msg = typeof rawMessage === 'string' && rawMessage.trim() ? rawMessage.trim() : 'Routing job failed.';
  if (env.googleMapsApiKey && msg.includes(env.googleMapsApiKey)) {
    msg = msg.split(env.googleMapsApiKey).join('[REDACTED]');
  }
  return msg.slice(0, MAX_LAST_ERROR_LENGTH);
}

export function computeRoutingJobBackoffMs(
  attemptNumber,
  { baseBackoffMs = DEFAULT_BASE_BACKOFF_MS, jitterRatio = 0.2, randomFn = Math.random } = {},
) {
  const exp = Math.min(MAX_BACKOFF_MS, baseBackoffMs * 2 ** Math.max(0, attemptNumber - 1));
  const jitter = Math.floor(exp * jitterRatio * Math.max(0, Math.min(1, randomFn())));
  return Math.min(MAX_BACKOFF_MS, exp + jitter);
}

function buildRetryOrExhaustedData({
  attempts,
  maxAttempts,
  isPermanent,
  errorMessage,
  now,
  baseBackoffMs,
  jitterRatio,
  randomFn,
}) {
  const exhausted = Boolean(isPermanent) || attempts >= maxAttempts;
  if (exhausted) {
    return {
      nextStatus: 'EXHAUSTED',
      data: {
        status: 'EXHAUSTED',
        processingExpiresAt: null,
        nextRetryAt: null,
        lastError: sanitizeJobError(errorMessage),
      },
      nextRetryAt: null,
    };
  }

  const delayMs = computeRoutingJobBackoffMs(attempts, { baseBackoffMs, jitterRatio, randomFn });
  const nextRetryAt = new Date(now.getTime() + delayMs);
  return {
    nextStatus: 'FAILED',
    data: {
      status: 'FAILED',
      processingExpiresAt: null,
      nextRetryAt,
      lastError: sanitizeJobError(errorMessage),
    },
    nextRetryAt,
  };
}

/**
 * Atomically claims the next eligible OrderRoutingJob using FOR UPDATE SKIP LOCKED.
 *
 * Lock discipline:
 * - Sweeps expired final-attempt PROCESSING rows to EXHAUSTED outside the SKIP LOCKED TX.
 * - Claiming TX locks ONLY `order_routing_jobs` (never `orders`), preventing any
 *   job-lock -> order-lock deadlock cycle with order lifecycle transitions.
 */
export async function claimNextRoutingJob({
  leaseMs = env.routingJobLeaseMs,
  nowFn = () => new Date(),
  prismaClient = null,
} = {}) {
  const prisma = requirePrisma(prismaClient);
  const now = nowFn();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  // Sweep expired final-attempt rows outside SKIP LOCKED TX so attempts <= maxAttempts CHECK holds.
  await prisma.$executeRaw`
    UPDATE order_routing_jobs
    SET status = 'EXHAUSTED',
        processingExpiresAt = NULL,
        nextRetryAt = NULL,
        lastError = COALESCE(lastError, 'Worker lease expired on final attempt.'),
        updatedAt = NOW(3)
    WHERE status = 'PROCESSING'
      AND attempts >= maxAttempts
      AND processingExpiresAt IS NOT NULL
      AND processingExpiresAt <= ${now}
  `;

  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT id, attempts, maxAttempts
      FROM order_routing_jobs
      WHERE attempts < maxAttempts
        AND (
          status = 'PENDING'
          OR (status = 'FAILED' AND (nextRetryAt IS NULL OR nextRetryAt <= ${now}))
          OR (status = 'PROCESSING' AND processingExpiresAt IS NOT NULL AND processingExpiresAt <= ${now})
        )
      ORDER BY createdAt ASC, id ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `;

    const candidate = rows[0];
    if (!candidate) {
      return null;
    }

    const updatedJob = await tx.orderRoutingJob.update({
      where: { id: candidate.id },
      data: {
        status: 'PROCESSING',
        attempts: { increment: 1 },
        processingExpiresAt: leaseExpiresAt,
        lastError: null,
      },
    });

    return {
      job: updatedJob,
      leaseExpiresAt,
    };
  });
}

/**
 * Updates a claimed job to FAILED or EXHAUSTED ONLY if this worker still owns the lease.
 */
async function releaseJobFailureIfOwned(
  prisma,
  {
    job,
    leaseExpiresAt,
    errorMessage,
    isPermanent,
    now,
    baseBackoffMs,
    jitterRatio,
    randomFn,
  },
) {
  const transition = buildRetryOrExhaustedData({
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    isPermanent,
    errorMessage,
    now,
    baseBackoffMs,
    jitterRatio,
    randomFn,
  });

  const updated = await prisma.orderRoutingJob.updateMany({
    where: {
      id: job.id,
      status: 'PROCESSING',
      processingExpiresAt: leaseExpiresAt,
    },
    data: transition.data,
  });

  if (updated.count !== 1) {
    return {
      status: 'LEASE_LOST',
      id: job.id,
      reason: 'JOB_LEASE_LOST',
    };
  }

  return {
    status: transition.nextStatus,
    id: job.id,
    nextRetryAt: transition.nextRetryAt,
    error: transition.data.lastError,
  };
}

/**
 * Executes a claimed OrderRoutingJob:
 * 1. Invokes `routing.service.js` (`computeRoute`) OUTSIDE any database transaction.
 * 2. Persists inside a short MySQL transaction locking `orders` FIRST, then
 *    `order_routing_jobs` SECOND (canonical deadlock-free lock order).
 * 3. Verifies exact lease ownership on BOTH success and failure paths.
 * 4. Recalculates ETA from the current locked order state and preserves immutable
 *    `initialEstimatedDeliveryAt`.
 */
export async function executeClaimedRoutingJob(
  claimed,
  {
    routeFn = computeRoute,
    routeOptions = {},
    baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
    jitterRatio = 0.2,
    nowFn = () => new Date(),
    randomFn = Math.random,
    prismaClient = null,
    simulateCrashBeforeSave = false,
  } = {},
) {
  const prisma = requirePrisma(prismaClient);
  const { job, leaseExpiresAt } = claimed;

  let routeResult;
  try {
    routeResult = await routeFn(
      {
        origin: { lat: Number(job.originLat), lng: Number(job.originLng) },
        destination: { lat: Number(job.destLat), lng: Number(job.destLng) },
        travelMode: job.travelMode,
        routingPreference: job.routingPreference,
      },
      routeOptions,
    );
  } catch (err) {
    const isPermanent =
      err instanceof RoutingError ? !err.isTransient : err?.code === 'MISSING_COORDINATES' || err?.code === 'INVALID_COORDINATES';

    return releaseJobFailureIfOwned(prisma, {
      job,
      leaseExpiresAt,
      errorMessage: err?.message || 'Routing provider request failed.',
      isPermanent,
      now: nowFn(),
      baseBackoffMs,
      jitterRatio,
      randomFn,
    });
  }

  if (simulateCrashBeforeSave) {
    throw new AppError('Simulated worker crash before persistence.', 500, 'SIMULATED_CRASH');
  }

  const fetchedDate = routeResult?.fetchedAt ? new Date(routeResult.fetchedAt) : null;
  const routeCalculatedAt =
    fetchedDate && !Number.isNaN(fetchedDate.getTime()) ? fetchedDate : nowFn();

  const outcome = await prisma.$transaction(async (tx) => {
    // 1. Canonical lock order: ALWAYS lock `orders` FIRST.
    const orderRows = await tx.$queryRaw`
      SELECT id, restaurantId, status, version, preparingAt, deliveryLat, deliveryLng,
             initialEstimatedDeliveryAt, estimatedDeliveryAt, etaCalculatedAt,
             routeDistanceMeters, routeDurationSeconds, routePolyline,
             routeCalculatedAt, routeSource, routeIsApproximate
      FROM orders
      WHERE id = ${job.orderId}
      FOR UPDATE
    `;
    const lockedOrder = orderRows[0] || null;

    // 2. Lock `order_routing_jobs` SECOND.
    const jobRows = await tx.$queryRaw`
      SELECT id, status, processingExpiresAt, attempts, maxAttempts
      FROM order_routing_jobs
      WHERE id = ${job.id}
      FOR UPDATE
    `;
    const lockedJob = jobRows[0] || null;

    if (
      !lockedJob ||
      lockedJob.status !== 'PROCESSING' ||
      !lockedJob.processingExpiresAt ||
      new Date(lockedJob.processingExpiresAt).getTime() !== leaseExpiresAt.getTime()
    ) {
      return {
        status: 'LEASE_LOST',
        id: job.id,
        reason: 'JOB_LEASE_LOST',
      };
    }

    const txNow = nowFn();

    if (
      !lockedOrder ||
      lockedOrder.status === ORDER_STATUS.PENDING_PAYMENT ||
      isTerminalOrderStatus(lockedOrder.status)
    ) {
      await tx.orderRoutingJob.update({
        where: { id: lockedJob.id },
        data: {
          status: 'CANCELLED',
          processingExpiresAt: null,
          nextRetryAt: null,
          processedAt: txNow,
          lastError: 'Order is terminal or ineligible for routing upgrade.',
        },
      });
      return {
        status: 'CANCELLED',
        id: lockedJob.id,
        reason: 'ORDER_TERMINAL_OR_INELIGIBLE',
      };
    }

    const restaurant = await tx.restaurant.findUnique({
      where: { id: lockedOrder.restaurantId },
      select: { id: true, latitude: true, longitude: true, avgPrepTimeMin: true },
    });

    if (
      !restaurant ||
      !coordsMatch6dp(job.originLat, job.originLng, restaurant.latitude, restaurant.longitude) ||
      !coordsMatch6dp(job.destLat, job.destLng, lockedOrder.deliveryLat, lockedOrder.deliveryLng)
    ) {
      await tx.orderRoutingJob.update({
        where: { id: lockedJob.id },
        data: {
          status: 'CANCELLED',
          processingExpiresAt: null,
          nextRetryAt: null,
          processedAt: txNow,
          lastError: 'Route leg coordinates no longer match current order/restaurant.',
        },
      });
      return {
        status: 'CANCELLED',
        id: lockedJob.id,
        reason: 'COORDINATES_CHANGED',
      };
    }

    // Do not let an older provider route overwrite a newer provider-derived route.
    // MySQL $queryRaw returns TINYINT(1) booleans as 0/1 or false/true.
    const hasProviderRoute =
      lockedOrder.routeIsApproximate !== null &&
      lockedOrder.routeIsApproximate !== undefined &&
      !Number(lockedOrder.routeIsApproximate);
    if (
      hasProviderRoute &&
      lockedOrder.routeCalculatedAt !== null &&
      routeCalculatedAt.getTime() <= new Date(lockedOrder.routeCalculatedAt).getTime()
    ) {
      await tx.orderRoutingJob.update({
        where: { id: lockedJob.id },
        data: {
          status: 'CANCELLED',
          processingExpiresAt: null,
          nextRetryAt: null,
          processedAt: txNow,
          lastError: 'Superseded by newer provider route.',
        },
      });
      return {
        status: 'CANCELLED',
        id: lockedJob.id,
        reason: 'SUPERSEDED_BY_NEWER_ROUTE',
      };
    }

    // Clock monotonicity guard: treat worker clock behind etaCalculatedAt as retryable.
    if (
      lockedOrder.etaCalculatedAt !== null &&
      txNow.getTime() < new Date(lockedOrder.etaCalculatedAt).getTime()
    ) {
      const retryTransition = buildRetryOrExhaustedData({
        attempts: lockedJob.attempts,
        maxAttempts: lockedJob.maxAttempts,
        isPermanent: false,
        errorMessage: 'CLOCK_BEHIND: worker clock is earlier than persisted etaCalculatedAt.',
        now: txNow,
        baseBackoffMs,
        jitterRatio,
        randomFn,
      });

      await tx.orderRoutingJob.update({
        where: { id: lockedJob.id },
        data: retryTransition.data,
      });

      return {
        status: retryTransition.nextStatus,
        id: lockedJob.id,
        reason: 'CLOCK_BEHIND',
        nextRetryAt: retryTransition.nextRetryAt,
      };
    }

    // Recalculate ETA from the CURRENT locked order state (never stale expectedStatus/expectedVersion).
    const eta = computeOrderEta({
      status: lockedOrder.status,
      avgPrepTimeMin: restaurant.avgPrepTimeMin,
      preparingAt: lockedOrder.preparingAt ?? null,
      restaurantToCustomerSeconds: routeResult.durationSeconds,
      riderToRestaurantSeconds: 0,
      routeSource: routeResult.routeSource,
      isApproximate: Boolean(routeResult.isApproximate),
      now: txNow,
    });

    await tx.order.update({
      where: { id: lockedOrder.id },
      data: {
        // Never modify initialEstimatedDeliveryAt.
        estimatedDeliveryAt: eta.estimatedDeliveryAt,
        etaCalculatedAt: eta.calculatedAt,
        etaSource: eta.etaSource,
        etaIsApproximate: eta.isApproximate,
        routeDistanceMeters: routeResult.distanceMeters,
        routeDurationSeconds: routeResult.durationSeconds,
        routePolyline: routeResult.encodedPolyline ?? null,
        routeCalculatedAt,
        routeSource: routeResult.routeSource,
        routeIsApproximate: Boolean(routeResult.isApproximate),
      },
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

    await tx.orderRoutingJob.update({
      where: { id: lockedJob.id },
      data: {
        status: 'SUCCEEDED',
        processingExpiresAt: null,
        nextRetryAt: null,
        processedAt: txNow,
        lastError: null,
      },
    });

    return {
      status: 'SUCCEEDED',
      id: lockedJob.id,
      orderId: lockedOrder.id,
      orderVersion: lockedOrder.version,
      triggerStatus: lockedOrder.status,
      routeSource: routeResult.routeSource,
      isApproximate: Boolean(routeResult.isApproximate),
    };
  });

  if (outcome.status === 'SUCCEEDED') {
    void publishOrderChange(job.orderId);
  }
  return outcome;
}

export async function processPendingRoutingJobsBatch({
  batchSize = env.routingJobBatchSize,
  leaseMs = env.routingJobLeaseMs,
  routeFn = computeRoute,
  routeOptions = {},
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
  jitterRatio = 0.2,
  nowFn = () => new Date(),
  randomFn = Math.random,
  prismaClient = null,
} = {}) {
  const results = [];
  for (let i = 0; i < batchSize; i += 1) {
    const claimed = await claimNextRoutingJob({ leaseMs, nowFn, prismaClient });
    if (!claimed) {
      break;
    }
    try {
      const outcome = await executeClaimedRoutingJob(claimed, {
        routeFn,
        routeOptions,
        baseBackoffMs,
        jitterRatio,
        nowFn,
        randomFn,
        prismaClient,
      });
      results.push(outcome);
    } catch (err) {
      results.push({
        status: 'ERROR',
        id: claimed.job.id,
        code: err?.code || 'ROUTING_WORKER_ERROR',
        error: sanitizeJobError(err?.message),
      });
    }
  }
  return {
    processedCount: results.length,
    results,
  };
}

/**
 * Controlled background polling loop, started and stopped by the server lifecycle in server.js.
 */
export function startRoutingWorker({
  intervalMs = env.routingJobPollIntervalMs,
  batchSize = env.routingJobBatchSize,
  leaseMs = env.routingJobLeaseMs,
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
  onError = null,
} = {}) {
  let stopped = false;
  let inFlightPromise = null;

  const runTick = async () => {
    if (stopped || inFlightPromise) {
      return;
    }

    inFlightPromise = (async () => {
      try {
        await processPendingRoutingJobsBatch({ batchSize, leaseMs, baseBackoffMs });
      } catch (err) {
        if (typeof onError === 'function') {
          onError(err);
        } else {
          console.error(`[RoutingWorker] Batch error: ${sanitizeJobError(err?.message)}`);
        }
      } finally {
        inFlightPromise = null;
      }
    })();

    await inFlightPromise;
  };

  const timer = setInterval(runTick, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    isRunning: () => !stopped,
    triggerOnce: runTick,
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (inFlightPromise) {
        await inFlightPromise;
      }
    },
  };
}
