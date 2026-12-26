import { Prisma } from '@prisma/client';
import { getPrismaClient } from '../config/mysql.js';
import { getPaymentGateway } from '../gateways/paymentGateway.interface.js';
import '../gateways/mockPayment.gateway.js';
import { AppError } from '../utils/AppError.js';
import { decimalToPaise, paiseToDecimalString } from '../utils/money.js';
import { computeNextRefundState } from '../utils/paymentStateMachine.js';

const DEFAULT_WORKER_LEASE_MS = 30_000;
const DEFAULT_BASE_BACKOFF_MS = 5_000;
const CLAIM_DEADLOCK_MAX_ATTEMPTS = 3;
const CLAIM_DEADLOCK_BASE_DELAY_MS = 25;
const ADMIN_RETRY_MAX_ATTEMPTS = 7;
const ROW_LOCK_WAIT_MS = 3_000;
const ROW_LOCK_POLL_MS = 25;
// If a Prisma transaction reaches its limit (5 seconds by default) while a statement is still
// running, the connection goes back to the pool out of step, and later queries on it can get
// each other's answers. So refund transactions never wait in MySQL for a row lock (`retryWhileLocked`),
// and the higher limit leaves room for slow statements.
const REFUND_TX_OPTIONS = { timeout: 15_000 };
const EXECUTE_DB_MAX_ATTEMPTS = 5;
const EXECUTE_DB_BASE_DELAY_MS = 100;
const PROVIDER_LOOKUP_TIMEOUT_MS = 10_000;
const RECONCILE_MIN_DELAY_MS = 30_000;
const RECONCILE_MAX_DELAY_MS = 15 * 60_000;
const REASON_SEPARATOR = ' Cause: ';
// Starts `lastError` while a refund the provider has completed is not recorded yet.
const CONFIRMED_PREFIX = 'Provider confirmed this refund';
const RECHECK_NOTE = 'Provider has no record of this refund. Checking once more before its balance is released.';
const BALANCE_PENDING_NOTE = 'Waiting for another refund or void of this payment to be settled.';

// Errors raised by Prisma itself. PrismaClientValidationError is left out on purpose: it
// means the query was written wrongly, not that the database failed.
const PRISMA_DATABASE_ERROR_NAMES = new Set([
  'PrismaClientKnownRequestError',
  'PrismaClientUnknownRequestError',
  'PrismaClientInitializationError',
  'PrismaClientRustPanicError',
]);
// Unreachable, connect timeout, operation timeout, connection closed, pool timeout,
// transaction API error (such as an expired transaction), write conflict, too many connections.
const TRANSIENT_PRISMA_CODES = new Set([
  'P1001',
  'P1002',
  'P1008',
  'P1017',
  'P2024',
  'P2028',
  'P2034',
  'P2037',
]);
// Raw queries (P2010): too many connections, server shutdown, lock wait timeout, deadlock,
// server gone away, connection lost, row locked (NOWAIT).
const TRANSIENT_MYSQL_CODES = new Set(['1040', '1053', '1205', '1213', '2006', '2013', '3572']);

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

/**
 * True only for conflicts where MySQL has already rolled the whole transaction back:
 * - P2034: Prisma's write-conflict/deadlock code for model queries
 * - P2010 with meta.code 1213 (ER_LOCK_DEADLOCK): the same deadlock in a raw query
 *
 * Lock wait timeouts (1205) are excluded because MySQL rolls back only the statement.
 */
function isTransientDeadlock(err) {
  return err?.code === 'P2034' || (err?.code === 'P2010' && String(err?.meta?.code) === '1213');
}

/** True for errors that Prisma or MySQL raised, whether or not a retry could help. */
function isDatabaseFailure(err) {
  return PRISMA_DATABASE_ERROR_NAMES.has(err?.name);
}

/** The database failures that a fresh transaction may get past. */
function isTransientDatabaseFailure(err) {
  if (!isDatabaseFailure(err)) {
    return false;
  }
  const code = err.code || err.errorCode;
  if (code) {
    return (
      TRANSIENT_PRISMA_CODES.has(code) ||
      (code === 'P2010' && TRANSIENT_MYSQL_CODES.has(String(err.meta?.code)))
    );
  }
  // Prisma gives some dropped connections no code at all.
  return /can't reach database server|connection (reset|refused|closed)|closed the connection|broken pipe|server has gone away/i.test(
    err.message || '',
  );
}

/** True when a FOR UPDATE NOWAIT found the row locked. MySQL gives up at once (error 3572). */
function isRowLocked(err) {
  return err?.code === 'P2010' && String(err?.meta?.code) === '3572';
}

/**
 * Runs a transaction that takes its row locks with NOWAIT, again from the start while one of them
 * is held by somebody else, for about 3 seconds. The rollback in between is essential: MySQL can't
 * see a deadlock with a transaction that keeps its locks and polls for another one.
 *
 * Some writes lock a second row. `status` is in the index behind a foreign key, so changing it
 * makes MySQL take a shared lock on the parent: the payment for a refund request, the order for a
 * payment. Transactions take that lock first, or the write itself would wait for it.
 */
async function retryWhileLocked(runTransaction) {
  const giveUpAt = Date.now() + ROW_LOCK_WAIT_MS;
  for (;;) {
    try {
      return await runTransaction();
    } catch (err) {
      if (!isRowLocked(err) || Date.now() >= giveUpAt) {
        throw err;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, ROW_LOCK_POLL_MS * (1 + Math.random())));
  }
}

/**
 * True while an unsettled refund is cleared to be sent: every earlier provider call definitively
 * failed and no new one has been made, so it needs no share of the balance yet.
 *
 * `processedAt` is when the provider's last answer became final. SUCCEEDED refunds keep it. On
 * any other refund it is set only by an admin retry of an EXHAUSTED refund, or by the balance
 * check when it puts a refund on hold after a confirmed failure. The balance check clears it
 * before a call can be made. `lastError` can quote the provider, so it never decides this.
 */
function isClearedRetry(refundRequest) {
  return refundRequest.processedAt !== null;
}

/**
 * Runs one self-contained database unit, starting it again from scratch when it fails with
 * a retryable error. `runUnit` must open its own transaction (or be a single autocommit
 * statement) and must never call the payment gateway. No retry starts after `deadline`.
 */
async function withDatabaseRetry(
  operation,
  runUnit,
  { label, isRetryable, maxAttempts, baseDelayMs, deadline = null },
) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runUnit(attempt);
    } catch (err) {
      if (!isRetryable(err)) {
        throw err;
      }
      const code = err?.code || err?.errorCode || err?.name || 'UNKNOWN';
      const context = `operation=${operation} attempt=${attempt}/${maxAttempts} code=${code}`;
      // Exponential backoff plus up to 100% jitter.
      const delayMs = Math.round(baseDelayMs * 2 ** (attempt - 1) * (1 + Math.random()));
      const pastDeadline = deadline !== null && Date.now() + delayMs >= deadline.getTime();
      if (attempt >= maxAttempts || pastDeadline) {
        console.error(`[RefundWorker] ${label} persisted, giving up: ${context}`);
        throw err;
      }
      console.warn(`[RefundWorker] ${label}, retrying: ${context} delayMs=${delayMs}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** Retries claim steps on confirmed deadlocks only: waits 25-50ms, then 50-100ms. */
function withDeadlockRetry(operation, runUnit) {
  return withDatabaseRetry(operation, runUnit, {
    label: 'Database deadlock',
    isRetryable: isTransientDeadlock,
    maxAttempts: CLAIM_DEADLOCK_MAX_ATTEMPTS,
    baseDelayMs: CLAIM_DEADLOCK_BASE_DELAY_MS,
  });
}

/**
 * Retries the database steps around the gateway call on transient failures, for at most
 * about 3 seconds and never past the lease. Both steps lock and re-check their rows.
 */
function withExecuteRetry(operation, leaseExpiresAt, runUnit) {
  return withDatabaseRetry(operation, runUnit, {
    label: 'Database error',
    isRetryable: isTransientDatabaseFailure,
    maxAttempts: EXECUTE_DB_MAX_ATTEMPTS,
    baseDelayMs: EXECUTE_DB_BASE_DELAY_MS,
    deadline: leaseExpiresAt,
  });
}

/**
 * Atomically claims the next eligible RefundRequest using FOR UPDATE SKIP LOCKED
 * so concurrent workers never process the same request simultaneously.
 *
 * A PROCESSING row whose lease expired on its final attempt is claimed with
 * `isFinalCheck: true` and no extra attempt: the provider may already have refunded it, so
 * its status is looked up and no refund is sent. Refunds whose outcome is still unknown wait
 * in the same state, with `processingExpiresAt` as the time of the next check.
 *
 * `hadNoRecord` is true when an earlier status check found that the provider has no record of this
 * refund, and nothing has been sent since. That check sets `nextRetryAt`, which means nothing else
 * on a row that waits for a check. A row left behind by a crash can still have an old value there,
 * but no `lastError`, because every claim that may send a refund clears it.
 *
 * A refund whose payment is locked at the moment is passed over, so it does not hold up the rest.
 *
 * Every deadlock retry reads the clock again so a retried claim still gets a full lease.
 */
export async function claimNextRefundRequest({ leaseMs = DEFAULT_WORKER_LEASE_MS } = {}) {
  const prisma = requirePrisma();

  const lockedPaymentIds = [];
  const claimOnce = () => prisma.$transaction(async (tx) => {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    const rows = await tx.$queryRaw`
      SELECT id, paymentId, status, attempts, maxAttempts, nextRetryAt, lastError
      FROM refund_requests
      WHERE (
        (
          attempts < maxAttempts
          AND (
            status = 'PENDING'
            OR (status = 'FAILED' AND (nextRetryAt IS NULL OR nextRetryAt <= ${now}))
          )
        )
        OR (status = 'PROCESSING' AND processingExpiresAt IS NOT NULL AND processingExpiresAt <= ${now})
      )
      ${lockedPaymentIds.length > 0 ? Prisma.sql`AND paymentId NOT IN (${Prisma.join(lockedPaymentIds)})` : Prisma.empty}
      ORDER BY createdAt ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `;

    const candidate = rows[0];
    if (!candidate) {
      return null;
    }
    const isFinalCheck = candidate.attempts >= candidate.maxAttempts;
    try {
      // The update below needs this lock too (see `retryWhileLocked`).
      await tx.$queryRaw`SELECT id FROM payments WHERE id = ${candidate.paymentId} FOR SHARE NOWAIT`;
    } catch (err) {
      if (!isRowLocked(err)) {
        throw err;
      }
      return { lockedPaymentId: candidate.paymentId }; // Ends the transaction and its locks.
    }

    const updated = await tx.refundRequest.update({
      where: { id: candidate.id },
      data: {
        status: 'PROCESSING',
        ...(isFinalCheck ? {} : { attempts: { increment: 1 }, lastError: null }),
        processingExpiresAt: leaseExpiresAt,
      },
      include: {
        payment: true,
        order: true,
      },
    });

    return {
      refundRequest: updated,
      leaseExpiresAt,
      isFinalCheck,
      hadNoRecord:
        candidate.status !== 'FAILED' && candidate.lastError !== null && candidate.nextRetryAt !== null,
    };
  }, REFUND_TX_OPTIONS);

  for (;;) {
    const claimed = await withDeadlockRetry('claim', claimOnce);
    if (!claimed?.lockedPaymentId) {
      return claimed;
    }
    lockedPaymentIds.push(claimed.lockedPaymentId);
  }
}

/**
 * Records a refund the provider has completed. Locks the request and the payment, and only
 * the worker that still holds the lease may write.
 */
async function saveCompletedRefund({ refundRequest, leaseExpiresAt }, gwResponse) {
  const prisma = requirePrisma();
  const amountPaise = decimalToPaise(refundRequest.amount, 'refundRequest.amount');
  const now = new Date();
  const succeeded = {
    status: 'SUCCEEDED',
    id: refundRequest.id,
    providerRefundId: gwResponse.providerRefundId,
    isSimulated: Boolean(gwResponse.isSimulated),
  };

  // The money has already moved, so a database failure here must not lose the result.
  return withExecuteRetry('save', leaseExpiresAt, (attempt) => retryWhileLocked(() => prisma.$transaction(async (tx) => {
    // The order comes first, as in the services that lock an order and then its payment.
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${refundRequest.orderId} FOR SHARE NOWAIT`;
    const reqRows = await tx.$queryRaw`
      SELECT id, status, processingExpiresAt, providerRefundId
      FROM refund_requests
      WHERE id = ${refundRequest.id}
      FOR UPDATE NOWAIT
    `;
    const lockedReq = reqRows[0];
    // If the connection dropped during COMMIT, the previous attempt may have been saved.
    if (
      attempt > 1 &&
      lockedReq?.status === 'SUCCEEDED' &&
      lockedReq.providerRefundId === gwResponse.providerRefundId
    ) {
      return succeeded;
    }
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
      WHERE id = ${refundRequest.paymentId}
      FOR UPDATE NOWAIT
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

    return succeeded;
  }, REFUND_TX_OPTIONS)));
}

/**
 * Asks the provider, by idempotency key, what happened to this refund. This is a read-only
 * lookup: it never sends money and never throws. The outcome is one of:
 * - 'completed': the provider says the refund went through (`result`, details not yet checked)
 * - 'failed': the provider confirms it did not, by a FAILED status or by having no record
 * - 'unknown': anything else, including pending, unreachable or timed out
 */
async function findCompletedRefund(refundRequest, { lookupTimeoutMs = PROVIDER_LOOKUP_TIMEOUT_MS } = {}) {
  const payment = refundRequest.payment;
  let timer = null;
  try {
    const gateway = getPaymentGateway(payment.provider);
    const result = await Promise.race([
      gateway.fetchRefundStatus({
        idempotencyKey: refundRequest.idempotencyKey,
        providerPaymentId: payment.providerPaymentId || payment.providerOrderId,
        providerRefundId: refundRequest.providerRefundId,
      }),
      new Promise((resolve, reject) => {
        timer = setTimeout(
          () => reject(new AppError('Provider refund lookup timed out.', 504, 'PROVIDER_LOOKUP_TIMEOUT')),
          lookupTimeoutMs,
        );
      }),
    ]);

    const status = String(result?.status || 'UNKNOWN').toUpperCase();
    if (status === 'SUCCEEDED') {
      return { outcome: 'completed', result };
    }
    const detail = result?.failureMessage || result?.failureCode;
    return {
      outcome: status === 'FAILED' ? 'failed' : 'unknown',
      note: `Provider refund status: ${status}${detail ? ` (${String(detail).slice(0, 80)})` : ''}.`,
    };
  } catch (err) {
    if (err?.code === 'GATEWAY_REFUND_NOT_FOUND') {
      return { outcome: 'failed', notFound: true, note: 'Provider has no record of this refund.' };
    }
    console.error(`[RefundWorker] Provider refund lookup failed: code=${err?.code || err?.name || 'UNKNOWN'}`);
    return { outcome: 'unknown', unreachable: true, note: 'Provider refund status could not be checked.' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Waits half the refund's age before the next status check, between 30 seconds and 15
 * minutes, so checks spread out without having to store a counter.
 */
function getReconcileDelayMs(refundRequest) {
  const ageMs = Date.now() - new Date(refundRequest.createdAt).getTime();
  return Math.min(RECONCILE_MAX_DELAY_MS, Math.max(RECONCILE_MIN_DELAY_MS, Math.round(ageMs / 2)));
}

/**
 * Ends this worker's turn on a refund that will not be sent to the provider again. PROCESSING
 * keeps it for a later status check; EXHAUSTED leaves it for a manual retry. Does nothing if
 * another worker holds the lease by now. With `hadNoRecord` one more "no record" answer from the
 * provider is enough to give the refund up (see `claimNextRefundRequest`).
 */
async function settleRefund(
  { refundRequest, leaseExpiresAt },
  { status, lastError, providerRefundId, hadNoRecord = false },
) {
  const prisma = requirePrisma();
  const keepChecking = status === 'PROCESSING';
  const delayMs = keepChecking ? getReconcileDelayMs(refundRequest) : null;

  await withExecuteRetry('settle', leaseExpiresAt, () => prisma.refundRequest.updateMany({
    where: {
      id: refundRequest.id,
      status: 'PROCESSING',
      processingExpiresAt: leaseExpiresAt,
    },
    data: {
      status,
      ...(providerRefundId ? { providerRefundId } : {}),
      // No attempts left means the next claim is a status check, never another refund call.
      ...(keepChecking && refundRequest.attempts < refundRequest.maxAttempts
        ? { maxAttempts: refundRequest.attempts }
        : {}),
      processingExpiresAt: keepChecking ? new Date(Date.now() + delayMs) : null,
      nextRetryAt: keepChecking && hadNoRecord ? new Date(Date.now() + delayMs) : null,
      processedAt: null,
      lastError,
    },
  }));
  return delayMs;
}

/**
 * Records a refund the provider says it completed. The customer has the money, so whatever
 * goes wrong here the refund is never marked EXHAUSTED and never sent again: it stays
 * PROCESSING, flagged in `lastError`, and later status checks try to record it again.
 *
 * - Lease lost: throws and writes nothing, because another worker owns the refund now.
 * - Provider details or payment balance do not add up: flagged as an accounting discrepancy.
 *   The payment is not changed.
 * - Saving fails for another reason: flagged, then the error is thrown to be reported.
 */
async function recordConfirmedRefund(claimed, confirmed, { cause = null } = {}) {
  const { refundRequest } = claimed;
  const { providerRefundId, amountPaise: confirmedPaise } = confirmed;
  let failure;
  let detailsMatch = false;
  try {
    const expectedPaise = decimalToPaise(refundRequest.amount, 'refundRequest.amount');
    detailsMatch = Boolean(providerRefundId) && (confirmedPaise ?? expectedPaise) === expectedPaise;
    if (!detailsMatch) {
      throw new AppError(
        `Provider refund details do not match this request (reference ${String(providerRefundId || 'missing').slice(0, 64)}).`,
        409,
        'PROVIDER_REFUND_MISMATCH',
      );
    }
    return await saveCompletedRefund(claimed, confirmed);
  } catch (err) {
    if (err?.code === 'REFUND_LEASE_LOST') {
      throw err;
    }
    failure = err;
  }

  const isDiscrepancy = failure instanceof AppError;
  const amount = confirmedPaise === undefined || confirmedPaise === null
    ? 'amount not stated'
    : `${confirmedPaise} paise`;
  // Ids and the amount are logged on purpose: they are what a manual reconciliation needs.
  console.error(
    `[RefundWorker] Provider refund confirmed but not recorded: problem=${isDiscrepancy ? 'ACCOUNTING_DISCREPANCY' : 'SAVE_FAILED'} ` +
      `code=${failure?.code || failure?.errorCode || failure?.name || 'UNKNOWN'} refundRequestId=${refundRequest.id} ` +
      `paymentId=${refundRequest.paymentId} providerRefundId=${providerRefundId || 'missing'} confirmedPaise=${confirmedPaise ?? 'not-stated'}`,
  );

  const problem = isDiscrepancy
    ? `ACCOUNTING DISCREPANCY: ${failure.message}`
    : 'Saving it failed.';
  const lastError = `${CONFIRMED_PREFIX} (${amount}). ${problem}${cause ? `${REASON_SEPARATOR}${cause}` : ''}`.slice(0, 255);
  try {
    await settleRefund(claimed, {
      status: 'PROCESSING',
      lastError,
      // A reference that came with the wrong details may belong to another refund.
      providerRefundId: detailsMatch ? providerRefundId : null,
    });
  } catch (settleErr) {
    // The row is still PROCESSING. After the lease, the provider is asked before any new call.
    console.error(
      `[RefundWorker] Confirmed refund could not be flagged: code=${settleErr?.code || settleErr?.errorCode || settleErr?.name || 'UNKNOWN'} refundRequestId=${refundRequest.id}`,
    );
    throw isDiscrepancy ? settleErr : failure;
  }
  if (!isDiscrepancy) {
    throw failure;
  }
  return { status: 'PROCESSING', id: refundRequest.id, code: failure.code, error: lastError };
}

/**
 * Settles a refund that will not be sent to the provider again, from what the provider says:
 * - completed: recorded as SUCCEEDED, or kept and flagged if it cannot be recorded
 * - failed: marked EXHAUSTED for a manual retry
 * - unknown: kept PROCESSING, so any worker checks it again later. It is never marked
 *   EXHAUSTED, because the customer may already have the money.
 *
 * "No record" may only mean that the provider has not registered a call yet. It counts as a
 * failure when a second separate check gets the same answer, or on the first attempt when no call
 * can be in progress. The first check can run while a slow call by the last worker is still open.
 * Failing to reach the provider does not count as an answer, and any other answer starts over.
 * Set `callMayBeInFlight` right after a refund call with an unclear result.
 *
 * Every refund that may have reached the provider is given up here and nowhere else.
 * Pass `priorLookup` to use a status that was looked up earlier in the same turn.
 */
async function exhaustUnlessRefunded(
  claimed,
  reason,
  { providerRefundId = null, callMayBeInFlight = false, priorLookup = null, lookupTimeoutMs } = {},
) {
  const refundRequest = {
    ...claimed.refundRequest,
    providerRefundId: providerRefundId || claimed.refundRequest.providerRefundId,
  };
  const lookup = priorLookup || (await findCompletedRefund(refundRequest, { lookupTimeoutMs }));

  if (lookup.outcome === 'completed') {
    return recordConfirmedRefund(claimed, lookup.result, { cause: reason });
  }

  // Once the provider has confirmed a refund, a later contradicting answer cannot undo that.
  const wasConfirmed = Boolean(refundRequest.lastError?.startsWith(CONFIRMED_PREFIX));
  // A cleared retry that never got as far as a call needs no second check.
  const noRecordIsFinal = claimed.isFinalCheck
    ? claimed.hadNoRecord || isClearedRetry(refundRequest)
    : refundRequest.attempts <= 1 && !callMayBeInFlight;
  const isUnknown =
    wasConfirmed || lookup.outcome === 'unknown' || (Boolean(lookup.notFound) && !noRecordIsFinal);
  const status = isUnknown ? 'PROCESSING' : 'EXHAUSTED';
  // The note goes first so that a long gateway message cannot push it out of the column.
  const lastError = wasConfirmed
    ? refundRequest.lastError
    : `${lookup.note}${REASON_SEPARATOR}${reason}`.slice(0, 255);

  const delayMs = await settleRefund(claimed, {
    status,
    lastError,
    providerRefundId: refundRequest.providerRefundId,
    hadNoRecord: Boolean(lookup.notFound || (lookup.unreachable && noRecordIsFinal)),
  });
  if (isUnknown) {
    console.warn(`[RefundWorker] Refund outcome still unknown, checking again: delayMs=${delayMs}`);
  }
  return { status, id: refundRequest.id, error: lastError };
}

/**
 * Decides, in one transaction that holds the payment lock, whether this refund may be sent.
 *
 * Every other request on the payment that has been claimed before and is not settled counts as
 * reserved, whatever its age or lease: the provider may have paid it. A request that passes is
 * itself PROCESSING, so the next check on the same payment counts it. Checks on one payment run
 * one after the other, so together they can never let through more than was captured.
 * SUCCEEDED requests are already part of `refundedAmount`, and EXHAUSTED ones reserve nothing.
 * Neither do cleared retries, so competing retries cannot block each other. A cleared retry
 * loses that state here when it passes, and counts as reserved from then on.
 *
 * A later attempt is treated like a cleared retry once the provider confirms that the earlier
 * calls failed: by a FAILED status, or by having no record in two separate checks. An expired
 * lease alone proves nothing, so until then the refund keeps its share.
 *
 * Returns null when the refund may be sent, otherwise one of:
 * - `{ rejection }`: it does not fit. A first attempt or cleared retry is marked EXHAUSTED before
 *   the lock is released, so two competing requests cannot reject each other. Other attempts
 *   throw instead, because an earlier call may still be in progress.
 * - `{ status: 'PROCESSING', note }`: another unsettled refund is in the way and the provider has
 *   had no record of this one only once. It keeps its share and is checked again later.
 * - `{ status: 'FAILED', note }`: only an unsettled void is in the way or, for a cleared retry,
 *   any unsettled refund. It waits until that is settled.
 * Nothing is sent and no attempt is used in the last two cases.
 */
async function reserveRefundBalance(tx, { refundRequest, leaseExpiresAt, hadNoRecord }, priorLookup) {
  // Same lock order as saving the result: the request, then its payment.
  const reqRows = await tx.$queryRaw`
    SELECT status, processingExpiresAt
    FROM refund_requests
    WHERE id = ${refundRequest.id}
    FOR UPDATE NOWAIT
  `;
  const lockedReq = reqRows[0];
  // A worker that lost its lease must not send: its share may have been given to another refund.
  if (
    lockedReq?.status !== 'PROCESSING' ||
    !lockedReq.processingExpiresAt ||
    new Date(lockedReq.processingExpiresAt).getTime() !== leaseExpiresAt.getTime()
  ) {
    throw new AppError('RefundRequest lease lost before the gateway call.', 409, 'REFUND_LEASE_LOST');
  }

  const payRows = await tx.$queryRaw`
    SELECT id, status, amount, refundedAmount
    FROM payments
    WHERE id = ${refundRequest.paymentId}
    FOR UPDATE NOWAIT
  `;
  const lockedPayment = payRows[0];
  if (!lockedPayment) {
    throw new AppError('Associated payment not found for RefundRequest.', 404, 'PAYMENT_NOT_FOUND');
  }

  // The first plain read of this transaction, so it sees everything committed before the lock.
  const unsettled = await tx.refundRequest.findMany({
    where: {
      paymentId: refundRequest.paymentId,
      id: { not: refundRequest.id },
      OR: [
        { status: 'PROCESSING' },
        { status: { in: ['PENDING', 'FAILED'] }, attempts: { gt: 0 } },
      ],
    },
    select: { amount: true, type: true, processedAt: true },
  });
  const isCleared =
    isClearedRetry(refundRequest) ||
    (priorLookup?.outcome === 'failed' && (!priorLookup.notFound || hadNoRecord));
  const reserved = unsettled.filter((other) => !isClearedRetry(other));
  const assertFits = (others) =>
    computeNextRefundState({
      currentStatus: lockedPayment.status,
      paymentAmountPaise: decimalToPaise(lockedPayment.amount, 'payment.amount'),
      alreadyRefundedPaise: others.reduce(
        (sum, other) => sum + decimalToPaise(other.amount, 'refundRequest.amount'),
        decimalToPaise(lockedPayment.refundedAmount, 'payment.refundedAmount'),
      ),
      refundDeltaPaise: decimalToPaise(refundRequest.amount, 'refundRequest.amount'),
      requestType: refundRequest.type,
    });

  const putOnHold = async (status, note) => {
    const until = new Date(Date.now() + getReconcileDelayMs(refundRequest));
    await tx.refundRequest.update({
      where: { id: refundRequest.id },
      data: {
        status,
        attempts: { decrement: 1 },
        processingExpiresAt: status === 'PROCESSING' ? until : null,
        nextRetryAt: until, // On a PROCESSING row this records the first "no record" answer.
        processedAt: isCleared ? new Date() : null,
        lastError: note,
      },
    });
    return { status, note };
  };

  try {
    // A cleared retry is refused only for money that has really been refunded.
    assertFits(isCleared ? [] : reserved.filter((other) => other.type !== 'VOID_RELEASE'));
  } catch (err) {
    if (!(err instanceof AppError)) {
      throw err;
    }
    if (refundRequest.attempts > 1 && !isCleared) {
      assertFits([]); // Throws when it does not fit even without the other requests.
      return putOnHold('PROCESSING', RECHECK_NOTE);
    }
    await tx.refundRequest.update({
      where: { id: refundRequest.id },
      data: {
        status: 'EXHAUSTED',
        processingExpiresAt: null,
        processedAt: null,
        lastError: err.message.slice(0, 255),
      },
    });
    return { rejection: err };
  }

  try {
    assertFits(reserved);
  } catch (err) {
    if (!(err instanceof AppError)) {
      throw err;
    }
    return putOnHold('FAILED', BALANCE_PENDING_NOTE);
  }
  if (isClearedRetry(refundRequest)) {
    // From here on the provider may be called, so this refund holds its share of the balance.
    await tx.refundRequest.update({ where: { id: refundRequest.id }, data: { processedAt: null } });
  }
  return null;
}

/**
 * Executes a single claimed RefundRequest:
 * 0. On any attempt after the first, asks the provider about the earlier attempts, and sends the
 *    refund again only if the provider confirms that it did not go through.
 * 1. Calls the payment gateway OUTSIDE any MySQL transaction using the durable `idempotencyKey`.
 * 2. Applies the result inside a fresh MySQL transaction locking `payments` and `refund_requests`
 *    with `FOR UPDATE`, preventing over-refunding and handling lease loss / crash recovery safely.
 * 3. When no attempts are left, checks the refund's status with the provider and gives up only
 *    on a confirmed failure.
 */
export async function executeClaimedRefundRequest(
  claimed,
  { baseBackoffMs = DEFAULT_BASE_BACKOFF_MS, simulateCrashBeforeSave = false, lookupTimeoutMs } = {},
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
        processedAt: null,
        lastError: 'COD orders cannot be refunded via payment gateway.',
      },
    });
    return { status: 'EXHAUSTED', id: refundRequest.id };
  }

  if (claimed.isFinalCheck) {
    // Keep the original cause across repeated checks.
    const cause = refundRequest.lastError?.split(REASON_SEPARATOR).slice(1).join(REASON_SEPARATOR);
    const wasConfirmed = refundRequest.lastError?.startsWith(CONFIRMED_PREFIX);
    const defaultCause = wasConfirmed ? null : 'Worker lease expired on the final attempt.';
    return exhaustUnlessRefunded(claimed, cause || defaultCause, { lookupTimeoutMs });
  }

  // An earlier attempt may have refunded the customer without the result being saved.
  let priorLookup = null;
  if (refundRequest.attempts > 1) {
    priorLookup = await findCompletedRefund(refundRequest, { lookupTimeoutMs });
    if (priorLookup.outcome === 'completed') {
      return recordConfirmedRefund(claimed, priorLookup.result);
    }
    if (priorLookup.outcome === 'unknown') {
      if (refundRequest.attempts >= refundRequest.maxAttempts) {
        return exhaustUnlessRefunded(claimed, 'The outcome of an earlier attempt is unknown.', {
          priorLookup,
        });
      }
      const backoffMs = baseBackoffMs * 2 ** Math.max(0, refundRequest.attempts - 1);
      await prisma.refundRequest.updateMany({
        where: {
          id: refundRequest.id,
          status: 'PROCESSING',
          processingExpiresAt: leaseExpiresAt,
        },
        data: {
          status: 'FAILED',
          processingExpiresAt: null,
          nextRetryAt: new Date(Date.now() + backoffMs),
          // Not reaching the provider says nothing new; any real answer ends the cleared state.
          ...(priorLookup.unreachable ? {} : { processedAt: null }),
          lastError: priorLookup.note,
        },
      });
      return { status: 'FAILED', id: refundRequest.id, error: priorLookup.note };
    }
  }

  const amountPaise = decimalToPaise(refundRequest.amount, 'refundRequest.amount');
  const gateway = getPaymentGateway(payment.provider);

  // Pre-gateway DB validation (short transaction, released BEFORE calling external gateway)
  // Prevents calling the gateway for over-refunds or ineligible payment states.
  let refusal;
  try {
    refusal = await withExecuteRetry('pre-check', leaseExpiresAt, () =>
      retryWhileLocked(() =>
        prisma.$transaction((tx) => reserveRefundBalance(tx, claimed, priorLookup), REFUND_TX_OPTIONS)));
  } catch (preErr) {
    // The gateway was not called and the refund was not judged invalid, so try again later
    // under the normal attempt limit instead of giving up on it.
    if (isDatabaseFailure(preErr)) {
      const lastError = 'Database error during the pre-gateway check; no gateway call was made on this attempt.';
      if (refundRequest.attempts >= refundRequest.maxAttempts) {
        return exhaustUnlessRefunded(claimed, lastError, { priorLookup, lookupTimeoutMs });
      }
      const backoffMs = baseBackoffMs * 2 ** Math.max(0, refundRequest.attempts - 1);

      await prisma.refundRequest.updateMany({
        where: {
          id: refundRequest.id,
          status: 'PROCESSING',
          processingExpiresAt: leaseExpiresAt,
        },
        data: {
          status: 'FAILED',
          processingExpiresAt: null,
          nextRetryAt: new Date(Date.now() + backoffMs),
          lastError,
        },
      });
      return { status: 'FAILED', id: refundRequest.id, error: lastError };
    }

    // A programming error is not a verdict on the refund either. Leave the row PROCESSING, so
    // it is claimed again after the lease under the normal attempt limit. After a lost lease the
    // row belongs to another worker.
    if (!(preErr instanceof AppError) || preErr.code === 'REFUND_LEASE_LOST') {
      throw preErr;
    }

    // An earlier attempt may have reached the provider, so ask before giving up.
    return exhaustUnlessRefunded(claimed, preErr.message, { priorLookup, lookupTimeoutMs });
  }
  if (refusal?.rejection) {
    throw refusal.rejection;
  }
  if (refusal) {
    return { status: refusal.status, id: refundRequest.id, error: refusal.note };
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
    if (isPermanent) {
      // A timeout or lost reply can hide a refund that did go through.
      return exhaustUnlessRefunded(claimed, String(err?.message || 'Gateway refund failed'), {
        callMayBeInFlight: !err?.permanent,
        lookupTimeoutMs,
      });
    }
    const backoffMs = baseBackoffMs * 2 ** Math.max(0, refundRequest.attempts - 1);
    const nextRetryAt = new Date(Date.now() + backoffMs);

    await prisma.refundRequest.updateMany({
      where: {
        id: refundRequest.id,
        status: 'PROCESSING',
        processingExpiresAt: leaseExpiresAt,
      },
      data: {
        status: 'FAILED',
        processingExpiresAt: null,
        nextRetryAt,
        lastError: String(err?.message || 'Gateway refund failed').slice(0, 255),
      },
    });

    return {
      status: 'FAILED',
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
    const msg = isPending
      ? `Gateway refund is ${gwStatus}; awaiting reconciliation.`
      : `Gateway refund returned non-success status: ${gwStatus}.`;
    if (isPermanent) {
      const outcome = await exhaustUnlessRefunded(claimed, msg, {
        providerRefundId: gwResponse?.providerRefundId,
        callMayBeInFlight: gwStatus !== 'FAILED',
        lookupTimeoutMs,
      });
      return {
        gatewayStatus: gwStatus,
        providerRefundId: gwResponse?.providerRefundId || null,
        ...outcome,
      };
    }
    const backoffMs = baseBackoffMs * 2 ** Math.max(0, refundRequest.attempts - 1);
    const nextRetryAt = new Date(Date.now() + backoffMs);

    await prisma.refundRequest.updateMany({
      where: {
        id: refundRequest.id,
        status: 'PROCESSING',
        processingExpiresAt: leaseExpiresAt,
      },
      data: {
        status: 'FAILED',
        ...(gwResponse?.providerRefundId ? { providerRefundId: gwResponse.providerRefundId } : {}),
        processingExpiresAt: null,
        nextRetryAt,
        lastError: msg.slice(0, 255),
      },
    });

    return {
      status: 'FAILED',
      gatewayStatus: gwStatus,
      id: refundRequest.id,
      providerRefundId: gwResponse?.providerRefundId || null,
      error: msg,
    };
  }

  return recordConfirmedRefund(claimed, gwResponse);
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
      const isUnexpected = !(err instanceof AppError);
      if (isUnexpected) {
        // Prisma messages can quote query data, so only their code is logged.
        const detail = String(err?.name).startsWith('PrismaClient')
          ? `code=${err.code || err.errorCode || 'NONE'}`
          : `message=${String(err?.message).slice(0, 200)}`;
        console.error(
          `[RefundWorker] Refund left PROCESSING for a later attempt: error=${err?.name || 'UNKNOWN'} ${detail}`,
        );
      }
      results.push({
        // The row stays PROCESSING after an unexpected error, or for the worker that took it over.
        status: isUnexpected || err.code === 'REFUND_LEASE_LOST' ? 'PROCESSING' : 'EXHAUSTED',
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

/**
 * Puts a refund back in the queue for another provider call, on an admin's request. A refund
 * whose outcome is still unknown is refused: it is only looked up, never sent again.
 *
 * EXHAUSTED means that every earlier call definitively failed, so the retry is cleared (see
 * `isClearedRetry`) and reserves no balance until it passes the check. Any other refund may have
 * been paid, so its retry keeps its share. A retried PROCESSING refund is never cleared here, but
 * it keeps the result of an earlier status check, so retrying it does not start the checks over.
 *
 * Reads and writes under the row lock, which the balance check also takes first. A check that is
 * under way therefore finishes before the retry decides, or finds its lease gone and sends nothing.
 *
 * It never waits for the lock inside a transaction (see REFUND_TX_OPTIONS). A locked row is tried
 * again in a fresh transaction, for about 3 seconds, and then reported as busy.
 */
export async function retryExhaustedRefundRequest({ refundRequestId }) {
  const prisma = requirePrisma();

  const retryOnce = () => prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM refund_requests WHERE id = ${refundRequestId} FOR UPDATE NOWAIT`;
    // The first plain read of this transaction, so it sees everything committed before the lock.
    const existing = await tx.refundRequest.findUnique({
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

    // No attempts left while PROCESSING: the provider may already have refunded this.
    if (isExpiredProcessing && existing.attempts >= existing.maxAttempts) {
      throw new AppError(
        'The outcome of this refund is still unknown. Its status is being checked with the provider, so it cannot be retried yet.',
        409,
        'INVALID_REFUND_STATE',
      );
    }

    const nextMaxAttempts =
      existing.attempts >= existing.maxAttempts ? existing.attempts + 1 : existing.maxAttempts;
    const isCleared =
      existing.status === 'EXHAUSTED' || (existing.status === 'FAILED' && isClearedRetry(existing));

    // The update below needs this lock too (see `retryWhileLocked`).
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${existing.paymentId} FOR SHARE NOWAIT`;

    const updated = await tx.refundRequest.update({
      where: { id: refundRequestId },
      data: {
        status: 'PENDING',
        maxAttempts: nextMaxAttempts,
        nextRetryAt: isExpiredProcessing ? existing.nextRetryAt : null,
        processingExpiresAt: null,
        processedAt: isCleared ? new Date() : null,
        lastError: isExpiredProcessing ? existing.lastError : null,
      },
    });

    return { refundRequest: updated };
  }, REFUND_TX_OPTIONS);

  try {
    return await withDatabaseRetry('admin-retry', retryOnce, {
      label: 'Refund row locked or deadlocked',
      isRetryable: (err) => isRowLocked(err) || isTransientDeadlock(err),
      maxAttempts: ADMIN_RETRY_MAX_ATTEMPTS,
      baseDelayMs: CLAIM_DEADLOCK_BASE_DELAY_MS,
    });
  } catch (err) {
    if (!isRowLocked(err)) {
      throw err;
    }
    throw new AppError(
      'This refund is being updated right now. Nothing was changed, so please try again.',
      409,
      'REFUND_REQUEST_BUSY',
    );
  }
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
