import { getPrismaClient } from '../config/mysql.js';
import { getPaymentGateway } from '../gateways/paymentGateway.interface.js';
import '../gateways/mockPayment.gateway.js';
import { AppError } from '../utils/AppError.js';
import { decimalToPaise, paiseToDecimalString } from '../utils/money.js';
import { computeNextRefundState } from '../utils/paymentStateMachine.js';

const DEFAULT_WORKER_LEASE_MS = 30_000;
const DEFAULT_BASE_BACKOFF_MS = 5_000;

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

/**
 * Atomically claims the next eligible RefundRequest using FOR UPDATE SKIP LOCKED
 * so concurrent workers never process the same request simultaneously.
 *
 * Also sweeps expired PROCESSING rows that have already reached `maxAttempts`
 * into EXHAUSTED so a crash on the final attempt never leaves a row stuck forever.
 */
export async function claimNextRefundRequest({ leaseMs = DEFAULT_WORKER_LEASE_MS } = {}) {
  const prisma = requirePrisma();
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);

  // Sweep expired final-attempt PROCESSING rows outside the SKIP LOCKED transaction
  // to avoid gap-lock deadlocks between concurrent claimers.
  await prisma.$executeRaw`
    UPDATE refund_requests
    SET status = 'EXHAUSTED',
        processingExpiresAt = NULL,
        lastError = COALESCE(lastError, 'Worker lease expired on final attempt; manual retry required.'),
        updatedAt = NOW(3)
    WHERE status = 'PROCESSING'
      AND attempts >= maxAttempts
      AND processingExpiresAt IS NOT NULL
      AND processingExpiresAt <= ${now}
  `;

  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT id, attempts, maxAttempts
      FROM refund_requests
      WHERE attempts < maxAttempts
        AND (
          status = 'PENDING'
          OR (status = 'FAILED' AND (nextRetryAt IS NULL OR nextRetryAt <= ${now}))
          OR (status = 'PROCESSING' AND processingExpiresAt IS NOT NULL AND processingExpiresAt <= ${now})
        )
      ORDER BY createdAt ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `;

    const candidate = rows[0];
    if (!candidate) {
      return null;
    }

    const updated = await tx.refundRequest.update({
      where: { id: candidate.id },
      data: {
        status: 'PROCESSING',
        attempts: { increment: 1 },
        processingExpiresAt: leaseExpiresAt,
        lastError: null,
      },
      include: {
        payment: true,
        order: true,
      },
    });

    return {
      refundRequest: updated,
      leaseExpiresAt,
    };
  });
}

/**
 * Executes a single claimed RefundRequest:
 * 1. Calls the payment gateway OUTSIDE any MySQL transaction using the durable `idempotencyKey`.
 * 2. Applies the result inside a fresh MySQL transaction locking `payments` and `refund_requests`
 *    with `FOR UPDATE`, preventing over-refunding and handling lease loss / crash recovery safely.
 */
export async function executeClaimedRefundRequest(
  claimed,
  { baseBackoffMs = DEFAULT_BASE_BACKOFF_MS, simulateCrashBeforeSave = false } = {},
) {
  const prisma = requirePrisma();
  const { refundRequest, leaseExpiresAt } = claimed;
  const payment = refundRequest.payment;

  if (!payment) {
    throw new AppError('Associated payment not found for RefundRequest.', 404, 'PAYMENT_NOT_FOUND');
  }

  // Never refund COD orders
  if (payment.method === 'CASH_ON_DELIVERY') {
    await prisma.refundRequest.updateMany({
      where: {
        id: refundRequest.id,
        status: 'PROCESSING',
        processingExpiresAt: leaseExpiresAt,
      },
      data: {
        status: 'EXHAUSTED',
        processingExpiresAt: null,
        lastError: 'COD orders cannot be refunded via payment gateway.',
      },
    });
    return { status: 'EXHAUSTED', id: refundRequest.id };
  }

  const amountPaise = decimalToPaise(refundRequest.amount, 'refundRequest.amount');
  const gateway = getPaymentGateway(payment.provider);

  // Pre-gateway DB validation (short transaction, released BEFORE calling external gateway)
  // Prevents calling the gateway for over-refunds or ineligible payment states.
  try {
    await prisma.$transaction(async (tx) => {
      const preNow = new Date();
      const payRows = await tx.$queryRaw`
        SELECT id, status, amount, refundedAmount
        FROM payments
        WHERE id = ${payment.id}
        FOR UPDATE
      `;
      const lockedPayment = payRows[0];
      if (!lockedPayment) {
        throw new AppError('Associated payment not found for RefundRequest.', 404, 'PAYMENT_NOT_FOUND');
      }

      // Count earlier active PROCESSING requests on the same payment to prevent concurrent over-refunding.
      const earlierProcessing = await tx.refundRequest.findMany({
        where: {
          paymentId: payment.id,
          status: 'PROCESSING',
          processingExpiresAt: { gt: preNow },
          id: { not: refundRequest.id },
          OR: [
            { createdAt: { lt: refundRequest.createdAt } },
            { createdAt: refundRequest.createdAt, id: { lt: refundRequest.id } },
          ],
        },
        select: { amount: true },
      });

      const reservedPaise = earlierProcessing.reduce(
        (sum, r) => sum + decimalToPaise(r.amount, 'refundRequest.amount'),
        0,
      );

      computeNextRefundState({
        currentStatus: lockedPayment.status,
        paymentAmountPaise: decimalToPaise(lockedPayment.amount, 'payment.amount'),
        alreadyRefundedPaise: decimalToPaise(lockedPayment.refundedAmount, 'payment.refundedAmount') + reservedPaise,
        refundDeltaPaise: amountPaise,
        requestType: refundRequest.type,
      });
    });
  } catch (preErr) {
    await prisma.refundRequest.updateMany({
      where: {
        id: refundRequest.id,
        status: 'PROCESSING',
        processingExpiresAt: leaseExpiresAt,
      },
      data: {
        status: 'EXHAUSTED',
        processingExpiresAt: null,
        lastError: String(preErr?.message || 'Pre-gateway refund validation failed').slice(0, 255),
      },
    });
    throw preErr;
  }

  let gwResponse;
  try {
    if (refundRequest.type === 'VOID_RELEASE') {
      gwResponse = await gateway.voidAuthorization({
        providerPaymentId: payment.providerPaymentId || payment.providerOrderId,
        amountPaise,
        currency: payment.currency,
        idempotencyKey: refundRequest.idempotencyKey,
        reason: refundRequest.reason,
      });
    } else {
      gwResponse = await gateway.refundPayment({
        providerPaymentId: payment.providerPaymentId || payment.providerOrderId,
        amountPaise,
        currency: payment.currency,
        idempotencyKey: refundRequest.idempotencyKey,
        reason: refundRequest.reason,
      });
    }
  } catch (err) {
    const isPermanent = Boolean(err?.permanent) || refundRequest.attempts >= refundRequest.maxAttempts;
    const backoffMs = baseBackoffMs * 2 ** Math.max(0, refundRequest.attempts - 1);
    const nextRetryAt = isPermanent ? null : new Date(Date.now() + backoffMs);

    await prisma.refundRequest.updateMany({
      where: {
        id: refundRequest.id,
        status: 'PROCESSING',
        processingExpiresAt: leaseExpiresAt,
      },
      data: {
        status: isPermanent ? 'EXHAUSTED' : 'FAILED',
        processingExpiresAt: null,
        nextRetryAt,
        lastError: String(err?.message || 'Gateway refund failed').slice(0, 255),
      },
    });

    return {
      status: isPermanent ? 'EXHAUSTED' : 'FAILED',
      id: refundRequest.id,
      error: err?.message,
    };
  }

  if (simulateCrashBeforeSave) {
    throw new AppError('Simulated worker crash after gateway success.', 500, 'SIMULATED_CRASH');
  }

  // Explicitly inspect gateway response status; never assume non-throwing response means SUCCEEDED.
  if (gwResponse?.status !== 'SUCCEEDED') {
    const gwStatus = String(gwResponse?.status || 'UNKNOWN').toUpperCase();
    const isPending = gwStatus === 'PENDING' || gwStatus === 'PROCESSING';
    const isPermanent =
      (!isPending && Boolean(gwResponse?.permanent)) ||
      refundRequest.attempts >= refundRequest.maxAttempts;
    const backoffMs = baseBackoffMs * 2 ** Math.max(0, refundRequest.attempts - 1);
    const nextRetryAt = isPermanent ? null : new Date(Date.now() + backoffMs);
    const msg = isPending
      ? `Gateway refund is ${gwStatus}; awaiting reconciliation.`
      : `Gateway refund returned non-success status: ${gwStatus}.`;

    await prisma.refundRequest.updateMany({
      where: {
        id: refundRequest.id,
        status: 'PROCESSING',
        processingExpiresAt: leaseExpiresAt,
      },
      data: {
        status: isPermanent ? 'EXHAUSTED' : 'FAILED',
        ...(gwResponse?.providerRefundId ? { providerRefundId: gwResponse.providerRefundId } : {}),
        processingExpiresAt: null,
        nextRetryAt,
        lastError: msg.slice(0, 255),
      },
    });

    return {
      status: isPermanent ? 'EXHAUSTED' : 'FAILED',
      gatewayStatus: gwStatus,
      id: refundRequest.id,
      providerRefundId: gwResponse?.providerRefundId || null,
      error: msg,
    };
  }

  const now = new Date();

  return prisma.$transaction(async (tx) => {
    const reqRows = await tx.$queryRaw`
      SELECT id, status, processingExpiresAt
      FROM refund_requests
      WHERE id = ${refundRequest.id}
      FOR UPDATE
    `;
    const lockedReq = reqRows[0];
    if (
      !lockedReq ||
      lockedReq.status !== 'PROCESSING' ||
      !lockedReq.processingExpiresAt ||
      new Date(lockedReq.processingExpiresAt).getTime() !== leaseExpiresAt.getTime()
    ) {
      throw new AppError('RefundRequest lease lost before persistence.', 409, 'REFUND_LEASE_LOST');
    }

    const payRows = await tx.$queryRaw`
      SELECT id, status, amount, refundedAmount
      FROM payments
      WHERE id = ${payment.id}
      FOR UPDATE
    `;
    const lockedPayment = payRows[0];

    const next = computeNextRefundState({
      currentStatus: lockedPayment.status,
      paymentAmountPaise: decimalToPaise(lockedPayment.amount, 'payment.amount'),
      alreadyRefundedPaise: decimalToPaise(lockedPayment.refundedAmount, 'payment.refundedAmount'),
      refundDeltaPaise: amountPaise,
      requestType: refundRequest.type,
    });

    await tx.payment.update({
      where: { id: lockedPayment.id },
      data: {
        status: next.nextStatus,
        refundedAmount: paiseToDecimalString(next.nextRefundedPaise),
        refundedAt: now,
        version: { increment: 1 },
      },
    });

    await tx.refundRequest.update({
      where: { id: refundRequest.id },
      data: {
        status: 'SUCCEEDED',
        providerRefundId: gwResponse.providerRefundId,
        processingExpiresAt: null,
        processedAt: now,
        lastError: null,
      },
    });

    return {
      status: 'SUCCEEDED',
      id: refundRequest.id,
      providerRefundId: gwResponse.providerRefundId,
      isSimulated: Boolean(gwResponse.isSimulated),
    };
  });
}

export async function processPendingRefundsBatch({
  batchSize = 10,
  leaseMs = DEFAULT_WORKER_LEASE_MS,
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
} = {}) {
  const results = [];
  for (let i = 0; i < batchSize; i += 1) {
    const claimed = await claimNextRefundRequest({ leaseMs });
    if (!claimed) {
      break;
    }
    try {
      const outcome = await executeClaimedRefundRequest(claimed, { baseBackoffMs });
      results.push(outcome);
    } catch (err) {
      results.push({
        status: 'EXHAUSTED',
        id: claimed.refundRequest.id,
        code: err?.code || 'REFUND_EXECUTION_ERROR',
        error: err?.message || 'Refund execution failed',
      });
    }
  }
  return {
    processedCount: results.length,
    results,
  };
}

export async function retryExhaustedRefundRequest({ refundRequestId }) {
  const prisma = requirePrisma();
  const existing = await prisma.refundRequest.findUnique({
    where: { id: refundRequestId },
  });

  if (!existing) {
    throw new AppError('RefundRequest not found.', 404, 'REFUND_REQUEST_NOT_FOUND');
  }

  const isExpiredProcessing =
    existing.status === 'PROCESSING' &&
    existing.processingExpiresAt &&
    new Date(existing.processingExpiresAt).getTime() <= Date.now();

  if (existing.status !== 'EXHAUSTED' && existing.status !== 'FAILED' && !isExpiredProcessing) {
    throw new AppError(
      `Only EXHAUSTED, FAILED, or expired PROCESSING refund requests can be manually retried (current: ${existing.status}).`,
      409,
      'INVALID_REFUND_STATE',
    );
  }

  const nextMaxAttempts =
    existing.attempts >= existing.maxAttempts ? existing.attempts + 1 : existing.maxAttempts;

  const updated = await prisma.refundRequest.update({
    where: { id: refundRequestId },
    data: {
      status: 'PENDING',
      maxAttempts: nextMaxAttempts,
      nextRetryAt: null,
      processingExpiresAt: null,
      lastError: null,
    },
  });

  return { refundRequest: updated };
}

/**
 * Starts a controlled background refund-processing loop within this backend process.
 *
 * - Prevents overlapping batches within the same process via an in-flight guard.
 * - Catches errors without terminating the server.
 * - Supports graceful shutdown via `stop()`, which stops future polling and awaits
 *   any currently running batch.
 * - In a multi-instance deployment, multiple instances may safely run this worker
 *   simultaneously because `claimNextRefundRequest` uses `FOR UPDATE SKIP LOCKED`
 *   and `processingExpiresAt` leases for cross-instance coordination.
 */
export function startRefundWorker({
  intervalMs = 5_000,
  batchSize = 10,
  leaseMs = DEFAULT_WORKER_LEASE_MS,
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
        await processPendingRefundsBatch({ batchSize, leaseMs, baseBackoffMs });
      } catch (err) {
        if (typeof onError === 'function') {
          onError(err);
        } else {
          console.error(`[RefundWorker] Batch error: ${err?.message || 'Unknown error'}`);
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
