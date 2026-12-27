// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedDatabase } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { mockPaymentGateway } from '../src/gateways/mockPayment.gateway.js';
import {
  claimNextRefundRequest,
  executeClaimedRefundRequest,
  processPendingRefundsBatch,
  retryExhaustedRefundRequest,
} from '../src/services/refundWorker.service.js';
import { AppError } from '../src/utils/AppError.js';

/**
 * Database failures around the refund gateway call. Needs a migrated, throwaway MySQL database.
 *
 * Risk 1: the provider refunds, but saving the result fails.
 * Risk 2: the database fails in the check just before the provider call.
 * Final check: the provider's refund status is looked up before a refund is given up, and an
 * unclear answer never ends as EXHAUSTED.
 * Confirmed refunds: once the provider has refunded, the refund is never EXHAUSTED or resent.
 * Cleared retries and stalled refunds: a balance is released only on a confirmed failure.
 * Lock timeouts: a row that stays locked never changes a refund or breaks the connection pool.
 * Classification: only real database errors are treated as database failures.
 *
 * [SIMULATED] cases inject Prisma errors. [GENUINE MYSQL ...] cases make the server itself
 * fail the transaction. The payment gateway is always the in-memory mock. Every case runs
 * even if an earlier one fails, so one run against older code shows which risks are real.
 */

const DB_MAX_ATTEMPTS = 5;
const FINAL = { attempts: 4, maxAttempts: 5 }; // The next claim is attempt 5 of 5.

const connectionLost = () =>
  new Prisma.PrismaClientKnownRequestError('Injected: server has closed the connection', {
    code: 'P1017',
    clientVersion: 'test',
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const realRefundPayment = mockPaymentGateway.refundPayment.bind(mockPaymentGateway);
const realFetchRefundStatus = mockPaymentGateway.fetchRefundStatus.bind(mockPaymentGateway);
const realWarn = console.warn;
const realError = console.error;

async function runTests() {
  assert.equal(process.env.NODE_ENV, 'test', 'Run this suite with NODE_ENV=test only');
  mockPaymentGateway.reset();
  assert.equal(await connectMySQL(), true, 'MySQL must be connected');
  await claimIsolatedDatabase(getPrismaClient());

  const prisma = getPrismaClient();
  const realTransaction = prisma.$transaction.bind(prisma);
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrderIds = [];
  const failures = [];
  let customer = null;
  let restaurant = null;
  let orderSeq = 0;
  let safeToClean = false;
  let gatewayCalls = [];
  let statusChecks = [];
  let logs = [];

  async function createCase(refundData = {}) {
    orderSeq += 1;
    const order = await prisma.order.create({
      data: {
        orderNumber: `RDF-${suffix}-${orderSeq}`,
        customerId: customer.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '10 MG Road, Bengaluru',
        deliveryLat: 12.975,
        deliveryLng: 77.605,
        status: 'CANCELLED',
        subtotalAmount: '100.00',
        deliveryFee: '0.00',
        taxAmount: '0.00',
        totalAmount: '100.00',
        payments: {
          create: [
            {
              amount: '100.00',
              method: 'UPI',
              status: 'CAPTURED',
              provider: 'mock_gateway',
              providerPaymentId: `mock_pay_rdf_${suffix}_${orderSeq}`,
              paidAt: new Date(),
            },
          ],
        },
      },
      include: { payments: true },
    });
    createdOrderIds.push(order.id);
    const refund = await prisma.refundRequest.create({
      data: {
        orderId: order.id,
        paymentId: order.payments[0].id,
        type: 'REFUND',
        idempotencyKey: `rdf-${suffix}-${crypto.randomUUID()}`,
        amount: '100.00',
        reason: 'Refund database failure test',
        ...refundData,
      },
    });
    return { orderId: order.id, paymentId: order.payments[0].id, refund };
  }

  const loadRefund = (id) => prisma.refundRequest.findUnique({ where: { id } });
  const loadPayment = (id) => prisma.payment.findUnique({ where: { id } });

  /** Makes the next status check due now instead of in 30 seconds or more. */
  const makeCheckDue = (target) =>
    prisma.refundRequest.update({
      where: { id: target.refund.id },
      data: { processingExpiresAt: new Date(Date.now() - 1_000) },
    });

  async function assertNotRefunded({ paymentId }) {
    const payment = await loadPayment(paymentId);
    assert.equal(payment.status, 'CAPTURED');
    assert.equal(payment.refundedAmount.toFixed(2), '0.00');
    assert.equal(payment.version, 1);
  }

  /** The refund is recorded once and matches the only refund the provider made. */
  async function assertRefundedOnce({ paymentId, refund }) {
    const row = await loadRefund(refund.id);
    const payment = await loadPayment(paymentId);
    assert.equal(row.status, 'SUCCEEDED');
    assert.equal(
      row.providerRefundId,
      mockPaymentGateway.refundsByIdempotencyKey.get(refund.idempotencyKey).providerRefundId,
    );
    assert.equal(payment.status, 'REFUNDED');
    assert.equal(payment.refundedAmount.toFixed(2), '100.00');
    assert.equal(payment.version, 2, 'The payment must be updated exactly once');
    assert.ok(gatewayCalls.every((key) => key === refund.idempotencyKey));
  }

  /**
   * Intercepts only the transactions of one phase while a claimed refund is executed:
   * 'pre-check' is before the first gateway call, 'save' is after it.
   */
  function interceptPhase(phase, handler) {
    const state = { calls: 0 };
    prisma.$transaction = (fn, options) => {
      const current = gatewayCalls.length === 0 ? 'pre-check' : 'save';
      if (current !== phase) return realTransaction(fn, options);
      state.calls += 1;
      return handler({ call: state.calls, fn, options });
    };
    return state;
  }

  async function runCase(name, fn) {
    gatewayCalls = [];
    statusChecks = [];
    logs = [];
    mockPaymentGateway.refundPayment = async (args) => {
      gatewayCalls.push(args.idempotencyKey);
      return realRefundPayment(args);
    };
    mockPaymentGateway.fetchRefundStatus = async (args) => {
      statusChecks.push(args.idempotencyKey);
      return realFetchRefundStatus(args);
    };
    const collect = (...args) => logs.push(args.join(' '));
    console.warn = collect;
    console.error = collect;
    let error = null;
    try {
      await fn();
    } catch (err) {
      error = err;
    } finally {
      console.warn = realWarn;
      console.error = realError;
      prisma.$transaction = realTransaction;
      mockPaymentGateway.refundPayment = realRefundPayment;
      mockPaymentGateway.fetchRefundStatus = realFetchRefundStatus;
      await prisma.refundRequest.deleteMany({ where: { orderId: { in: createdOrderIds } } });
    }
    if (error) failures.push(name);
    console.log(`   ${error ? 'FAIL' : 'ok  '} ${name}`);
    if (error) console.log(`        ${String(error.message).trim().split('\n').slice(0, 6).join('\n        ')}`);
  }

  try {
    // The worker claims from the whole table, so refuse to share it with any data.
    assert.equal(
      await prisma.refundRequest.count(),
      0,
      'refund_requests must be empty: use a throwaway database',
    );
    safeToClean = true;
    customer = await prisma.user.create({
      data: {
        email: `rdf_${suffix}@example.com`,
        phone: `+15${Math.floor(1000000000 + Math.random() * 8999999999)}`,
        fullName: 'Refund database failure test',
        passwordHash: 'not-a-real-hash',
      },
    });
    restaurant = await prisma.restaurant.create({
      data: {
        name: `Refund db failure ${suffix}`,
        slug: `refund-db-failure-${suffix}`,
        addressLine: '1 MG Road',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
      },
    });

    // -------------------------------------------------------------------------
    console.log('Risk 1. Provider has refunded, then saving the result fails');

    await runCase('[GENUINE MYSQL DEADLOCK] final attempt, save is the deadlock victim', async () => {
      const target = await createCase(FINAL);
      const other = await createCase({ status: 'SUCCEEDED' });
      const victimCodes = [];
      let opponent = null;
      const claimed = await claimNextRefundRequest();
      const state = interceptPhase('save', async ({ call, fn, options }) => {
        if (call > 1) {
          await opponent;
          return realTransaction(fn, options);
        }
        try {
          return await realTransaction(async (tx) => {
            const result = await fn(tx); // The worker's real save, not yet committed.
            let ready;
            const isReady = new Promise((resolve) => {
              ready = resolve;
            });
            // 200 row changes make InnoDB choose the worker, not this transaction.
            opponent = realTransaction(
              async (otx) => {
                await otx.orderStatusHistory.createMany({
                  data: Array.from({ length: 200 }, () => ({
                    orderId: other.orderId,
                    toStatus: 'CANCELLED',
                    actorRole: 'SYSTEM',
                  })),
                });
                await otx.$queryRaw`SELECT id FROM restaurants WHERE id = ${restaurant.id} FOR UPDATE`;
                ready();
                await otx.$queryRaw`SELECT id FROM refund_requests WHERE id = ${target.refund.id} FOR UPDATE`;
              },
              { maxWait: 10_000, timeout: 20_000 },
            );
            opponent.catch(() => {});
            await Promise.race([isReady, opponent]);
            await tx.$queryRaw`SELECT id FROM restaurants WHERE id = ${restaurant.id} FOR UPDATE`;
            return result;
          });
        } catch (err) {
          victimCodes.push(`${err.code}/${err.meta?.code}`);
          throw err;
        }
      });
      const outcome = await executeClaimedRefundRequest(claimed);
      await opponent;
      assert.deepEqual(victimCodes, ['P2010/1213']);
      assert.equal(state.calls, 2);
      assert.equal(outcome.status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /operation=save attempt=1\/5 code=P2010 delayMs=\d+$/);
      for (const secret of [target.refund.id, target.refund.idempotencyKey, target.paymentId, 'mock_']) {
        assert.equal(logs[0].includes(secret), false, 'Logs must not carry refund or payment data');
      }
    });

    await runCase('[GENUINE MYSQL CONNECTION LOSS] final attempt, connection killed during save', async () => {
      const target = await createCase(FINAL);
      const claimed = await claimNextRefundRequest();
      let lossError = null;
      const state = interceptPhase('save', async ({ call, fn, options }) => {
        if (call > 1) return realTransaction(fn, options);
        try {
          return await realTransaction(async (tx) => {
            const result = await fn(tx);
            const [{ id }] = await tx.$queryRaw`SELECT CONNECTION_ID() AS id`;
            await prisma.$executeRawUnsafe(`KILL ${Number(id)}`);
            await tx.$queryRaw`SELECT 1`;
            return result;
          });
        } catch (err) {
          lossError = err;
          throw err;
        }
      });
      const outcome = await executeClaimedRefundRequest(claimed);
      assert.ok(lossError, 'The killed connection must fail the first save');
      console.log(`        connection loss surfaced as ${lossError.name} code=${lossError.code}`);
      assert.ok(state.calls >= 2);
      assert.equal(outcome.status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] save committed but the reply was lost: not applied twice', async () => {
      const target = await createCase(FINAL);
      const claimed = await claimNextRefundRequest();
      const state = interceptPhase('save', async ({ call, fn, options }) => {
        const result = await realTransaction(fn, options);
        if (call === 1) throw connectionLost();
        return result;
      });
      const outcome = await executeClaimedRefundRequest(claimed);
      assert.equal(state.calls, 2);
      assert.equal(outcome.status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] long outage: retries stop at the lease, a later check recovers', async () => {
      const target = await createCase();
      const state = interceptPhase('save', () => Promise.reject(connectionLost()));
      const startedAt = Date.now();
      const batch = await processPendingRefundsBatch({ batchSize: 1, leaseMs: 600 });
      assert.ok(Date.now() - startedAt < 900, 'Save retries must not run past the lease');
      assert.ok(state.calls >= 2 && state.calls < DB_MAX_ATTEMPTS, `Unexpected calls: ${state.calls}`);
      assert.ok(logs.some((line) => /giving up: operation=save/.test(line)));
      assert.equal(batch.results[0].status, 'PROCESSING', 'The refund is not exhausted');
      assert.equal((await loadRefund(target.refund.id)).status, 'PROCESSING');
      await assertNotRefunded(target);

      prisma.$transaction = realTransaction;
      await makeCheckDue(target);
      const recovered = await processPendingRefundsBatch({ batchSize: 1 });
      assert.equal(recovered.results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1, 'A refund the provider confirmed must not be sent again');
      await assertRefundedOnce(target);
    });

    await runCase('[LIVE MYSQL] lost lease is still rejected at once, without a retry', async () => {
      const target = await createCase();
      const claimed = await claimNextRefundRequest();
      const newerLease = new Date(Date.now() + 60_000);
      const state = interceptPhase('save', async ({ fn, options }) => {
        await prisma.refundRequest.update({
          where: { id: target.refund.id },
          data: { processingExpiresAt: newerLease },
        });
        return realTransaction(fn, options);
      });
      await assert.rejects(
        () => executeClaimedRefundRequest(claimed),
        (err) => err.code === 'REFUND_LEASE_LOST',
      );
      assert.equal(state.calls, 1);
      assert.deepEqual(logs, []);
      await assertNotRefunded(target);
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'PROCESSING');
      assert.equal(row.processingExpiresAt.getTime(), newerLease.getTime());
    });

    await runCase('[SIMULATED] outage past the final lease is recorded by the status check', async () => {
      const target = await createCase(FINAL);
      interceptPhase('save', () => Promise.reject(connectionLost()));
      const failed = await processPendingRefundsBatch({ batchSize: 1, leaseMs: 300 });
      assert.equal(failed.results[0].status, 'PROCESSING');
      prisma.$transaction = realTransaction;
      await makeCheckDue(target);
      const recovered = await processPendingRefundsBatch({ batchSize: 1 });
      assert.equal(recovered.results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1, 'The status check must not send another refund');
      assert.equal((await loadRefund(target.refund.id)).attempts, 5);
      await assertRefundedOnce(target);
    });

    // -------------------------------------------------------------------------
    console.log('Risk 2. Database fails in the check before the provider call');

    await runCase('[SIMULATED] brief failure on the final attempt still refunds', async () => {
      const target = await createCase(FINAL);
      const claimed = await claimNextRefundRequest();
      const state = interceptPhase('pre-check', ({ call, fn, options }) =>
        call === 1 ? Promise.reject(connectionLost()) : realTransaction(fn, options),
      );
      const outcome = await executeClaimedRefundRequest(claimed);
      assert.equal(outcome.status, 'SUCCEEDED');
      assert.equal(state.calls, 2);
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] longer failure is rescheduled and later refunds by itself', async () => {
      const target = await createCase();
      const claimed = await claimNextRefundRequest();
      const state = interceptPhase('pre-check', () => Promise.reject(connectionLost()));
      const outcome = await executeClaimedRefundRequest(claimed, { baseBackoffMs: 1 });
      assert.equal(state.calls, DB_MAX_ATTEMPTS);
      assert.equal(gatewayCalls.length, 0, 'The provider must not be called without the check');
      assert.equal(outcome.status, 'FAILED');
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'FAILED');
      assert.equal(row.attempts, 1);
      assert.equal(row.processingExpiresAt, null);
      assert.ok(row.nextRetryAt);
      assert.equal(row.lastError.includes('Injected'), false, 'Raw database errors must not be stored');
      await assertNotRefunded(target);

      prisma.$transaction = realTransaction;
      await sleep(20);
      const batch = await processPendingRefundsBatch({ batchSize: 1 });
      assert.equal(batch.results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] longer failure on the final attempt keeps the attempt limit', async () => {
      const target = await createCase(FINAL);
      const claimed = await claimNextRefundRequest();
      interceptPhase('pre-check', () => Promise.reject(connectionLost()));
      const outcome = await executeClaimedRefundRequest(claimed);
      assert.equal(outcome.status, 'PROCESSING', 'An earlier attempt may still be in progress');
      assert.equal(statusChecks.length, 1);

      prisma.$transaction = realTransaction;
      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'EXHAUSTED');
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'EXHAUSTED');
      assert.equal(row.attempts, 5);
      assert.equal(row.nextRetryAt, null);
      assert.equal(gatewayCalls.length, 0);
      await assertNotRefunded(target);
    });

    await runCase('[LIVE MYSQL] an invalid refund is still EXHAUSTED at once, without a retry', async () => {
      const target = await createCase({ amount: '150.00' });
      const claimed = await claimNextRefundRequest();
      const state = interceptPhase('pre-check', ({ fn, options }) => realTransaction(fn, options));
      await assert.rejects(
        () => executeClaimedRefundRequest(claimed),
        (err) => err.code === 'OVER_REFUND_REJECTED',
      );
      assert.equal(state.calls, 1);
      assert.equal(gatewayCalls.length, 0);
      assert.equal((await loadRefund(target.refund.id)).status, 'EXHAUSTED');
      await assertNotRefunded(target);
    });

    // -------------------------------------------------------------------------
    console.log('Final check. Provider status is looked up before a refund is given up');

    /** A refund whose worker died on the final attempt; `refunded` says how far it got. */
    async function createExpiredFinalAttempt({ refunded, ...data } = {}) {
      const target = await createCase({
        status: 'PROCESSING',
        attempts: 5,
        maxAttempts: 5,
        processingExpiresAt: new Date(Date.now() - 1_000),
        ...data,
      });
      if (refunded) {
        await realRefundPayment({
          idempotencyKey: target.refund.idempotencyKey,
          providerPaymentId: 'mock_pay',
          amountPaise: 10_000,
        });
      }
      return target;
    }

    async function assertExhausted(target, notePattern) {
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'EXHAUSTED');
      assert.equal(row.attempts, 5);
      assert.equal(row.processingExpiresAt, null);
      assert.equal(row.nextRetryAt, null);
      assert.match(row.lastError, notePattern);
      assert.equal(await claimNextRefundRequest(), null, 'It must not be picked up again');
    }

    /** Unknown outcome: recoverable, not refunded, and waiting for a later check. */
    async function assertAwaitingCheck(target, notePattern, { attempts = 5 } = {}) {
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'PROCESSING', 'An unknown outcome must never be EXHAUSTED');
      assert.equal(row.attempts, attempts);
      assert.equal(row.maxAttempts, attempts, 'The next claim must be a check, not a refund');
      const waitMs = row.processingExpiresAt.getTime() - Date.now();
      assert.ok(waitMs > 25_000 && waitMs <= 15 * 60_000, `Unexpected wait: ${waitMs}ms`);
      assert.match(row.lastError, notePattern);
      assert.equal(await claimNextRefundRequest(), null, 'It must wait for the next check');
      await assertNotRefunded(target);
      return waitMs;
    }

    await runCase('[SIMULATED CRASH] refunded, then crashed on the final attempt', async () => {
      const target = await createCase(FINAL);
      const claimed = await claimNextRefundRequest({ leaseMs: 100 });
      await assert.rejects(
        () => executeClaimedRefundRequest(claimed, { simulateCrashBeforeSave: true }),
        (err) => err.code === 'SIMULATED_CRASH',
      );
      await sleep(150);
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.processedCount, 1);
      assert.equal(batch.results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[LIVE MYSQL] provider has no record twice: EXHAUSTED, then a manual retry refunds once', async () => {
      const target = await createExpiredFinalAttempt();
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'PROCESSING');
      await assertAwaitingCheck(target, /^Provider has no record of this refund\./);
      await makeCheckDue(target);
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.results[0].status, 'EXHAUSTED');
      assert.equal(gatewayCalls.length, 0, 'The check must never send a refund');
      assert.equal(statusChecks.length, 2);
      await assertExhausted(target, /^Provider has no record of this refund\./);
      await assertNotRefunded(target);

      await retryExhaustedRefundRequest({ refundRequestId: target.refund.id });
      const retried = await processPendingRefundsBatch();
      assert.equal(retried.results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] provider confirms failure: EXHAUSTED with its reason, payment untouched', async () => {
      const target = await createExpiredFinalAttempt();
      mockPaymentGateway.fetchRefundStatus = async () => ({
        status: 'FAILED',
        failureMessage: 'Refund window closed',
      });
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.processedCount, 1);
      assert.equal(batch.results[0].status, 'EXHAUSTED');
      assert.equal(gatewayCalls.length, 0);
      await assertExhausted(target, /^Provider refund status: FAILED \(Refund window closed\)\./);
      await assertNotRefunded(target);
    });

    for (const [name, respond, notePattern] of [
      ['returns PENDING', async () => ({ status: 'PENDING' }), /status: PENDING\./],
      ['returns PROCESSING', async () => ({ status: 'PROCESSING' }), /status: PROCESSING\./],
      ['returns UNKNOWN', async () => ({ status: 'UNKNOWN' }), /status: UNKNOWN\./],
      ['returns an unfamiliar status', async () => ({ status: 'on_hold' }), /status: ON_HOLD\./],
      ['returns an empty response', async () => null, /status: UNKNOWN\./],
      [
        'reports a different amount',
        async () => ({ status: 'SUCCEEDED', providerRefundId: 'mock_other', amountPaise: 1 }),
        /details do not match/,
      ],
      ['reports success without a reference', async () => ({ status: 'SUCCEEDED' }), /details do not match/],
      [
        'lookup times out',
        async () => {
          throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        },
        /could not be checked/,
      ],
      [
        'is unavailable',
        async () => {
          throw new AppError('Service unavailable', 503, 'GATEWAY_UNAVAILABLE');
        },
        /could not be checked/,
      ],
    ]) {
      await runCase(`[SIMULATED] provider ${name}: stays recoverable, a later check records it once`, async () => {
        const target = await createExpiredFinalAttempt({ refunded: true });
        const liveFetch = mockPaymentGateway.fetchRefundStatus;
        mockPaymentGateway.fetchRefundStatus = respond;
        const batch = await processPendingRefundsBatch();
        assert.equal(batch.processedCount, 1);
        assert.equal(batch.results[0].status, 'PROCESSING');
        await assertAwaitingCheck(target, notePattern);

        mockPaymentGateway.fetchRefundStatus = liveFetch;
        await makeCheckDue(target);
        const [first, second] = await Promise.all([
          processPendingRefundsBatch(),
          processPendingRefundsBatch(),
        ]);
        assert.deepEqual(
          [...first.results, ...second.results].map((r) => r.status),
          ['SUCCEEDED'],
        );
        assert.equal((await processPendingRefundsBatch()).processedCount, 0);
        assert.equal(gatewayCalls.length, 0, 'Reconciliation must never send a refund');
        assert.deepEqual(statusChecks, [target.refund.idempotencyKey]);
        await assertRefundedOnce(target);
      });
    }

    await runCase('[SIMULATED] admin retry cannot resend a refund with an unknown outcome', async () => {
      const target = await createExpiredFinalAttempt({ refunded: true });
      const liveFetch = mockPaymentGateway.fetchRefundStatus;
      mockPaymentGateway.fetchRefundStatus = async () => ({ status: 'PENDING' });
      await processPendingRefundsBatch();
      await makeCheckDue(target);
      const before = await loadRefund(target.refund.id);
      await assert.rejects(retryExhaustedRefundRequest({ refundRequestId: target.refund.id }), {
        code: 'INVALID_REFUND_STATE',
      });
      assert.deepEqual(await loadRefund(target.refund.id), before);

      mockPaymentGateway.fetchRefundStatus = liveFetch;
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 0);
      await assertRefundedOnce(target);
    });

    await runCase('[LIVE MYSQL] admin retry never undoes a claim made at the same moment', async () => {
      const target = await createCase({
        status: 'PROCESSING',
        attempts: 1,
        processingExpiresAt: new Date(Date.now() - 1_000),
      });
      const newLease = new Date(Date.now() + 60_000);
      let retry;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM refund_requests WHERE id = ${target.refund.id} FOR UPDATE`;
        // The retry reads the old row, then waits for this lock before it can write.
        retry = retryExhaustedRefundRequest({ refundRequestId: target.refund.id }).then(
          () => null,
          (err) => err,
        );
        await sleep(500);
        await tx.refundRequest.update({
          where: { id: target.refund.id },
          data: { attempts: 2, processingExpiresAt: newLease },
        });
      });
      assert.equal((await retry)?.code, 'INVALID_REFUND_STATE');
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'PROCESSING');
      assert.equal(row.attempts, 2);
      assert.equal(row.processingExpiresAt.getTime(), newLease.getTime());
    });

    await runCase('[SIMULATED] provider lookup never answers: given up after its own time limit', async () => {
      const target = await createExpiredFinalAttempt();
      mockPaymentGateway.fetchRefundStatus = () => new Promise(() => {});
      const claimed = await claimNextRefundRequest();
      const startedAt = Date.now();
      const outcome = await Promise.race([
        executeClaimedRefundRequest(claimed, { lookupTimeoutMs: 50 }),
        sleep(2_000).then(() => assert.fail('The worker is still waiting for the provider')),
      ]);
      assert.ok(Date.now() - startedAt < 2_000);
      assert.equal(outcome.status, 'PROCESSING');
      assert.ok(logs.some((line) => line.includes('code=PROVIDER_LOOKUP_TIMEOUT')));
      await assertAwaitingCheck(target, /could not be checked/);
    });

    await runCase('[SIMULATED] repeated unclear checks, then a confirmed failure', async () => {
      const target = await createExpiredFinalAttempt();
      mockPaymentGateway.fetchRefundStatus = async () => ({ status: 'PENDING' });
      for (let check = 0; check < 4; check += 1) {
        const batch = await processPendingRefundsBatch();
        assert.equal(batch.results[0].status, 'PROCESSING');
        await assertAwaitingCheck(target, /^Provider refund status: PENDING\. Cause: Worker lease expired on the final attempt\.$/);
        await makeCheckDue(target);
      }
      mockPaymentGateway.fetchRefundStatus = async () => ({ status: 'FAILED' });
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'EXHAUSTED');
      assert.equal(gatewayCalls.length, 0);
      await assertExhausted(target, /^Provider refund status: FAILED\. Cause: Worker lease expired/);
      await assertNotRefunded(target);
    });

    await runCase('[SIMULATED] checks spread out as the refund gets older, up to 15 minutes', async () => {
      mockPaymentGateway.fetchRefundStatus = async () => ({ status: 'PENDING' });
      for (const [ageMs, expectedMs] of [
        [0, 30_000],
        [10 * 60_000, 5 * 60_000],
        [3 * 24 * 60 * 60_000, 15 * 60_000],
      ]) {
        const target = await createExpiredFinalAttempt({ createdAt: new Date(Date.now() - ageMs) });
        await processPendingRefundsBatch();
        const waitMs = await assertAwaitingCheck(target, /PENDING/);
        assert.ok(Math.abs(waitMs - expectedMs) < 3_000, `age ${ageMs}: waited ${waitMs}ms`);
      }
    });

    await runCase('[SIMULATED] final call times out and the provider finishes it later', async () => {
      const target = await createCase(FINAL);
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        throw new Error('ETIMEDOUT');
      };
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.results[0].status, 'PROCESSING');
      await assertAwaitingCheck(target, /^Provider has no record of this refund\. Cause: ETIMEDOUT$/);

      await realRefundPayment({
        idempotencyKey: target.refund.idempotencyKey,
        providerPaymentId: 'mock_pay',
        amountPaise: 10_000,
      });
      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1, 'Only the original call may reach the provider');
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] final call times out and the provider still has no record later', async () => {
      const target = await createCase(FINAL);
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        throw new Error('ETIMEDOUT');
      };
      await processPendingRefundsBatch();
      await assertAwaitingCheck(target, /no record/);
      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'EXHAUSTED');
      assert.equal(gatewayCalls.length, 1);
      await assertExhausted(target, /^Provider has no record of this refund\. Cause: ETIMEDOUT$/);
      await assertNotRefunded(target);
    });

    await runCase('[SIMULATED] final call returns PENDING: checked by the original key and reference', async () => {
      const target = await createCase(FINAL);
      const lookups = [];
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        return { status: 'PENDING', providerRefundId: 'mock_pending_ref' };
      };
      mockPaymentGateway.fetchRefundStatus = async (args) => {
        if (gatewayCalls.length === 0) return realFetchRefundStatus(args); // No record yet.
        lookups.push([args.idempotencyKey, args.providerRefundId]);
        return lookups.length === 1
          ? { status: 'PENDING' }
          : { status: 'SUCCEEDED', providerRefundId: 'mock_pending_ref', amountPaise: 10_000 };
      };
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.results[0].status, 'PROCESSING');
      assert.equal(batch.results[0].gatewayStatus, 'PENDING');
      await assertAwaitingCheck(target, /PENDING/);
      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      const expected = [target.refund.idempotencyKey, 'mock_pending_ref'];
      assert.deepEqual(lookups, [expected, expected]);
      assert.equal(gatewayCalls.length, 1);
      const row = await loadRefund(target.refund.id);
      assert.equal(row.providerRefundId, 'mock_pending_ref');
      assert.equal((await loadPayment(target.paymentId)).version, 2);
    });

    await runCase('[SIMULATED] early permanent rejection, provider unavailable: later only checked', async () => {
      const target = await createCase();
      const liveFetch = mockPaymentGateway.fetchRefundStatus;
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        throw Object.assign(new Error('Refund rejected'), { permanent: true });
      };
      mockPaymentGateway.fetchRefundStatus = async () => {
        throw new Error('ECONNREFUSED');
      };
      await processPendingRefundsBatch();
      await assertAwaitingCheck(target, /could not be checked\. Cause: Refund rejected$/, { attempts: 1 });
      mockPaymentGateway.fetchRefundStatus = liveFetch;
      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'EXHAUSTED');
      assert.equal(gatewayCalls.length, 1, 'The rejected refund must not be sent again');
      assert.equal((await loadRefund(target.refund.id)).lastError, 'Provider has no record of this refund. Cause: Refund rejected');
      await assertNotRefunded(target);
    });

    await runCase('[SIMULATED] rejected by our own check after an earlier unclear attempt', async () => {
      const target = await createCase({ amount: '150.00', attempts: 1 });
      mockPaymentGateway.fetchRefundStatus = async () => ({ status: 'PENDING' });
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.results[0].status, 'FAILED');
      assert.equal(gatewayCalls.length, 0);
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'FAILED', 'An invalid refund must not be EXHAUSTED while its outcome is unknown');
      assert.ok(row.nextRetryAt);
      await assertNotRefunded(target);
    });

    await runCase('[SIMULATED] final provider call times out after refunding', async () => {
      const target = await createCase(FINAL);
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        await realRefundPayment(args);
        throw new Error('ETIMEDOUT');
      };
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] database fails on the final attempt after an earlier hidden refund', async () => {
      const target = await createCase(FINAL);
      await realRefundPayment({
        idempotencyKey: target.refund.idempotencyKey,
        providerPaymentId: 'mock_pay',
        amountPaise: 10_000,
      });
      const claimed = await claimNextRefundRequest();
      interceptPhase('pre-check', ({ call, fn, options }) =>
        call === 1 ? Promise.reject(connectionLost()) : realTransaction(fn, options),
      );
      const outcome = await executeClaimedRefundRequest(claimed);
      assert.equal(outcome.status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 0);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] non-final failures do not trigger a status check', async () => {
      const target = await createCase();
      mockPaymentGateway.refundPayment = async () => {
        throw new Error('ETIMEDOUT');
      };
      const batch = await processPendingRefundsBatch({ batchSize: 1 });
      assert.equal(batch.results[0].status, 'FAILED');
      assert.equal(statusChecks.length, 0);
      assert.ok((await loadRefund(target.refund.id)).nextRetryAt);
    });

    await runCase('[SIMULATED CRASH] worker dies during the check: checked again, no extra attempt', async () => {
      const target = await createExpiredFinalAttempt({ refunded: true });
      const abandoned = await claimNextRefundRequest({ leaseMs: 50 });
      assert.equal(abandoned.refundRequest.id, target.refund.id);
      assert.equal(abandoned.refundRequest.attempts, 5);
      await sleep(80);
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.results[0].status, 'SUCCEEDED');
      assert.equal((await loadRefund(target.refund.id)).attempts, 5);
      assert.equal(gatewayCalls.length, 0);
      await assertRefundedOnce(target);
      await assert.rejects(
        () => executeClaimedRefundRequest(abandoned),
        (err) => err.code === 'REFUND_LEASE_LOST',
      );
      await assertRefundedOnce(target);
    });

    await runCase('[GENUINE MYSQL CONCURRENCY] racing workers check an expired refund once', async () => {
      for (let round = 0; round < 50; round += 1) {
        const target = await createExpiredFinalAttempt({ refunded: true });
        const batches = await Promise.all([
          processPendingRefundsBatch(),
          processPendingRefundsBatch(),
          processPendingRefundsBatch(),
        ]);
        assert.deepEqual(batches.flatMap((b) => b.results.map((r) => r.status)), ['SUCCEEDED']);
        assert.equal(statusChecks.length, round + 1);
        assert.equal(gatewayCalls.length, 0);
        await assertRefundedOnce(target);
      }
    });

    // -------------------------------------------------------------------------
    console.log('Confirmed refunds. Never EXHAUSTED and never sent again');

    /** Confirmed by the provider but not recorded: flagged, and only status checks may follow. */
    async function assertFlagged(target, notePattern, { attempts, providerRefundId }) {
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'PROCESSING', 'A confirmed refund must never be EXHAUSTED');
      assert.equal(row.attempts, attempts);
      assert.equal(row.maxAttempts, attempts, 'The next claim must be a check, not a refund');
      assert.ok(row.processingExpiresAt.getTime() > Date.now() + 25_000);
      assert.match(row.lastError, /^Provider confirmed this refund \(/);
      assert.match(row.lastError, notePattern);
      assert.equal(row.providerRefundId, providerRefundId);
      assert.equal(await claimNextRefundRequest(), null, 'It must wait for the next check');
    }
    const providerRefundIdOf = (target) =>
      mockPaymentGateway.refundsByIdempotencyKey.get(target.refund.idempotencyKey).providerRefundId;

    await runCase('[SIMULATED] confirmed by a status check, brief save failure: saved on the retry', async () => {
      const target = await createExpiredFinalAttempt({ refunded: true });
      const claimed = await claimNextRefundRequest();
      const state = interceptPhase('pre-check', ({ call, fn, options }) =>
        call === 1 ? Promise.reject(connectionLost()) : realTransaction(fn, options),
      );
      assert.equal((await executeClaimedRefundRequest(claimed)).status, 'SUCCEEDED');
      assert.equal(state.calls, 2);
      assert.equal(gatewayCalls.length, 0);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] saving keeps failing over several checks, then works', async () => {
      const target = await createCase();
      for (let round = 0; round < 3; round += 1) {
        prisma.$transaction = realTransaction;
        const claimed = await claimNextRefundRequest({ leaseMs: 300 });
        assert.equal(Boolean(claimed.isFinalCheck), round > 0);
        interceptPhase('save', () => Promise.reject(connectionLost()));
        await assert.rejects(() => executeClaimedRefundRequest(claimed), { code: 'P1017' });
        prisma.$transaction = realTransaction;
        await assertFlagged(target, /Saving it failed\./, {
          attempts: 1,
          providerRefundId: providerRefundIdOf(target),
        });
        await assertNotRefunded(target);
        await makeCheckDue(target);
      }
      const log = logs.find((line) => line.includes('confirmed but not recorded'));
      for (const part of [target.refund.id, target.paymentId, providerRefundIdOf(target), 'confirmedPaise=10000', 'code=P1017']) {
        assert.ok(log.includes(part), `The log must include ${part}`);
      }
      assert.equal(log.includes(target.refund.idempotencyKey), false);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] database completely down after the refund: next attempt asks first', async () => {
      const target = await createCase();
      interceptPhase('save', () => Promise.reject(connectionLost()));
      const realUpdateMany = prisma.refundRequest.updateMany.bind(prisma.refundRequest);
      prisma.refundRequest.updateMany = async () => {
        throw connectionLost();
      };
      try {
        const batch = await processPendingRefundsBatch({ batchSize: 1, leaseMs: 300 });
        assert.equal(batch.results[0].status, 'PROCESSING');
      } finally {
        prisma.refundRequest.updateMany = realUpdateMany;
        prisma.$transaction = realTransaction;
      }
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'PROCESSING');
      assert.equal(row.maxAttempts, 5, 'Nothing could be written during the outage');
      await assertNotRefunded(target);
      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1, 'The provider must be asked before anything is sent');
      await assertRefundedOnce(target);
    });

    await runCase('[LIVE MYSQL] accounting error at a status check: flagged, later recorded once', async () => {
      const target = await createExpiredFinalAttempt({ refunded: true });
      const setPayment = (data) => prisma.payment.update({ where: { id: target.paymentId }, data });
      await setPayment({ status: 'PARTIALLY_REFUNDED', refundedAmount: '50.00' });
      const expected = { attempts: 5, providerRefundId: providerRefundIdOf(target) };
      const batch = await processPendingRefundsBatch();
      assert.equal(batch.results[0].status, 'PROCESSING');
      await assertFlagged(target, /\(10000 paise\)\. ACCOUNTING DISCREPANCY: Refund exceeds remaining/, expected);
      assert.ok(logs.some((line) => /problem=ACCOUNTING_DISCREPANCY code=OVER_REFUND_REJECTED/.test(line)));

      // Later answers that contradict the confirmation must not turn it into a failure.
      const liveFetch = mockPaymentGateway.fetchRefundStatus;
      for (const respond of [
        async () => ({ status: 'FAILED' }),
        async () => ({ status: 'PENDING' }),
        async () => {
          throw new AppError('Not found', 404, 'GATEWAY_REFUND_NOT_FOUND');
        },
      ]) {
        mockPaymentGateway.fetchRefundStatus = respond;
        await makeCheckDue(target);
        assert.equal((await processPendingRefundsBatch()).results[0].status, 'PROCESSING');
        await assertFlagged(target, /ACCOUNTING DISCREPANCY/, expected);
      }
      const payment = await loadPayment(target.paymentId);
      assert.equal(payment.status, 'PARTIALLY_REFUNDED');
      assert.equal(payment.refundedAmount.toFixed(2), '50.00', 'The payment must not be changed');
      assert.equal(payment.version, 1);
      await makeCheckDue(target);
      await assert.rejects(retryExhaustedRefundRequest({ refundRequestId: target.refund.id }), {
        code: 'INVALID_REFUND_STATE',
      });

      mockPaymentGateway.fetchRefundStatus = liveFetch;
      await setPayment({ status: 'CAPTURED', refundedAmount: '0.00' }); // Corrected by hand.
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 0);
      await assertRefundedOnce(target);
    });

    await runCase('[LIVE MYSQL] accounting error right after the refund call: flagged, not sent again', async () => {
      const target = await createCase();
      const setPayment = (data) => prisma.payment.update({ where: { id: target.paymentId }, data });
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        const result = await realRefundPayment(args);
        await setPayment({ status: 'PARTIALLY_REFUNDED', refundedAmount: '50.00' });
        return result;
      };
      const batch = await processPendingRefundsBatch();
      assert.deepEqual(batch.results.map((r) => r.status), ['PROCESSING']);
      await assertFlagged(target, /ACCOUNTING DISCREPANCY/, {
        attempts: 1,
        providerRefundId: providerRefundIdOf(target),
      });
      const payment = await loadPayment(target.paymentId);
      assert.equal(payment.refundedAmount.toFixed(2), '50.00');
      assert.equal(payment.version, 1);

      await setPayment({ status: 'CAPTURED', refundedAmount: '0.00' });
      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] refund call confirms a different amount: flagged, payment untouched', async () => {
      const target = await createCase();
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        return { status: 'SUCCEEDED', providerRefundId: 'mock_partial', amountPaise: 4_000 };
      };
      const batch = await processPendingRefundsBatch();
      assert.deepEqual(batch.results.map((r) => r.status), ['PROCESSING']);
      await assertFlagged(target, /\(4000 paise\)\. ACCOUNTING DISCREPANCY: .*do not match.*mock_partial/, {
        attempts: 1,
        providerRefundId: null,
      });
      assert.equal(gatewayCalls.length, 1);
      await assertNotRefunded(target);
    });

    await runCase('[SIMULATED] reply lost on an early attempt: the retry records it without resending', async () => {
      const target = await createCase();
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        await realRefundPayment(args);
        throw new Error('ETIMEDOUT');
      };
      const claimed = await claimNextRefundRequest();
      assert.equal((await executeClaimedRefundRequest(claimed, { baseBackoffMs: 1 })).status, 'FAILED');
      await sleep(20);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] earlier attempt still pending: retries wait and never resend', async () => {
      const target = await createCase({ attempts: 1, maxAttempts: 3 });
      mockPaymentGateway.fetchRefundStatus = async () => ({ status: 'PENDING' });
      const second = await claimNextRefundRequest();
      assert.equal((await executeClaimedRefundRequest(second, { baseBackoffMs: 1 })).status, 'FAILED');
      await sleep(20);
      const third = await claimNextRefundRequest();
      assert.equal(third.refundRequest.attempts, 3);
      assert.equal((await executeClaimedRefundRequest(third)).status, 'PROCESSING');
      await assertAwaitingCheck(target, /status: PENDING\. Cause: The outcome of an earlier attempt/, { attempts: 3 });
      assert.equal(gatewayCalls.length, 0);
    });

    for (const [name, attempts, breakPreCheck, repair] of [
      [
        'database fails before the final call',
        3,
        () => {
          prisma.$transaction = () => Promise.reject(connectionLost());
        },
        () => {
          prisma.$transaction = realTransaction;
        },
      ],
      [
        'our own check rejects the retry',
        0,
        (target) =>
          prisma.payment.update({
            where: { id: target.paymentId },
            data: { status: 'PARTIALLY_REFUNDED', refundedAmount: '50.00' },
          }),
        (target) =>
          prisma.payment.update({
            where: { id: target.paymentId },
            data: { status: 'CAPTURED', refundedAmount: '0.00' },
          }),
      ],
    ]) {
      await runCase(`[SIMULATED] ${name} while an earlier call is still in progress: kept, then recorded`, async () => {
        const target = await createCase({ attempts });
        mockPaymentGateway.refundPayment = async (args) => {
          gatewayCalls.push(args.idempotencyKey);
          throw new Error('ETIMEDOUT');
        };
        const first = await claimNextRefundRequest();
        assert.equal((await executeClaimedRefundRequest(first, { baseBackoffMs: 1 })).status, 'FAILED');
        await sleep(20);
        const second = await claimNextRefundRequest();
        await breakPreCheck(target);
        assert.equal((await executeClaimedRefundRequest(second)).status, 'PROCESSING');
        await repair(target);
        await assertAwaitingCheck(target, /^Provider has no record/, { attempts: attempts + 2 });

        // The provider completes the first call only now.
        await realRefundPayment({
          idempotencyKey: target.refund.idempotencyKey,
          providerPaymentId: 'mock_pay',
          amountPaise: 10_000,
        });
        await makeCheckDue(target);
        assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
        assert.equal(gatewayCalls.length, 1);
        await assertRefundedOnce(target);
      });
    }

    for (const [name, reject] of [
      [
        'an error',
        async () => {
          throw Object.assign(new Error('Refund rejected'), { permanent: true });
        },
      ],
      ['a FAILED result', async () => ({ status: 'FAILED', permanent: true })],
    ]) {
      await runCase(`[SIMULATED] retry rejected by ${name} while the first call is still in progress`, async () => {
        const target = await createCase();
        mockPaymentGateway.refundPayment = async (args) => {
          gatewayCalls.push(args.idempotencyKey);
          if (gatewayCalls.length > 1) return reject();
          throw new Error('ETIMEDOUT');
        };
        const first = await claimNextRefundRequest();
        assert.equal((await executeClaimedRefundRequest(first, { baseBackoffMs: 1 })).status, 'FAILED');
        await sleep(20);
        assert.equal((await processPendingRefundsBatch()).results[0].status, 'PROCESSING');
        await assertAwaitingCheck(target, /^Provider has no record/, { attempts: 2 });

        // The provider completes the first call only now.
        await realRefundPayment({
          idempotencyKey: target.refund.idempotencyKey,
          providerPaymentId: 'mock_pay',
          amountPaise: 10_000,
        });
        await makeCheckDue(target);
        assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
        assert.equal(gatewayCalls.length, 2);
        await assertRefundedOnce(target);
      });
    }

    await runCase('[SIMULATED] final refund call outlasts the lease: kept, then recorded once', async () => {
      const target = await createCase(FINAL);
      let answer;
      const answered = new Promise((resolve) => {
        answer = resolve;
      });
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        await answered;
        return realRefundPayment(args);
      };
      const slow = await claimNextRefundRequest({ leaseMs: 300 });
      const slowResult = executeClaimedRefundRequest(slow).then(
        () => null,
        (err) => err,
      );
      await sleep(400);
      assert.equal(gatewayCalls.length, 1, 'The slow call must still be open');

      // Another worker takes over while the provider has not registered the call yet.
      const batch = await processPendingRefundsBatch();
      answer();
      assert.equal((await slowResult)?.code, 'REFUND_LEASE_LOST');
      assert.deepEqual(batch.results.map((r) => r.status), ['PROCESSING']);
      await assertAwaitingCheck(target, /^Provider has no record/);

      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[LIVE MYSQL] lease lost after a status check confirms: the new holder records it', async () => {
      const target = await createExpiredFinalAttempt({ refunded: true });
      const stale = await claimNextRefundRequest();
      await makeCheckDue(target);
      const holder = await claimNextRefundRequest();
      const before = await loadRefund(target.refund.id);
      await assert.rejects(() => executeClaimedRefundRequest(stale), { code: 'REFUND_LEASE_LOST' });
      assert.deepEqual(await loadRefund(target.refund.id), before);
      await assertNotRefunded(target);
      assert.equal((await executeClaimedRefundRequest(holder)).status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 0);
      await assertRefundedOnce(target);
    });

    // -------------------------------------------------------------------------
    console.log('Refund balance. Requests on one payment never pay out more than was captured');

    /** Another request on the same payment. The app creates only one, so it is inserted here. */
    const addRequest = async (target, data = {}) => {
      const refund = await prisma.refundRequest.create({
        data: {
          orderId: target.orderId,
          paymentId: target.paymentId,
          type: 'REFUND',
          idempotencyKey: `rdf-${suffix}-${crypto.randomUUID()}`,
          amount: '100.00',
          reason: 'Refund balance test',
          ...data,
        },
      });
      return { ...target, refund };
    };
    /** Waits for the first provider call, but not forever if the worker never makes it. */
    const waitForCall = async () => {
      for (let i = 0; i < 1_000 && gatewayCalls.length === 0; i += 1) await sleep(5);
      assert.ok(gatewayCalls.length > 0, 'The worker never called the provider');
    };
    const OLDER = { createdAt: new Date(Date.now() - 60 * 60_000) }; // Claimed before the others.
    const statusOf = async (target) => (await loadRefund(target.refund.id)).status;
    const makeRetryDue = (target) =>
      prisma.refundRequest.update({
        where: { id: target.refund.id },
        data: { nextRetryAt: new Date(Date.now() - 1_000) },
      });
    const refundThenLoseReply = async (args) => {
      gatewayCalls.push(args.idempotencyKey);
      await realRefundPayment(args);
      throw new Error('ETIMEDOUT');
    };

    /** What the provider really paid, and what we recorded, for all requests on the payment. */
    async function assertPaid(target, paise) {
      const rows = await prisma.refundRequest.findMany({ where: { paymentId: target.paymentId } });
      const paid = rows.reduce(
        (sum, row) => sum + (mockPaymentGateway.refundsByIdempotencyKey.get(row.idempotencyKey)?.amountPaise ?? 0),
        0,
      );
      assert.equal(paid, paise, `The provider paid ${paid} paise`);
      const recorded = rows.filter((row) => row.status === 'SUCCEEDED');
      const payment = await loadPayment(target.paymentId);
      assert.equal(Math.round(Number(payment.refundedAmount) * 100), paise);
      assert.equal(recorded.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0), paise);
      assert.equal(payment.version, 1 + recorded.length, 'Each refund must be recorded once');
    }

    await runCase('[GENUINE MYSQL CONCURRENCY] two full refunds at once: exactly one is paid', async () => {
      for (let round = 0; round < 40; round += 1) {
        const first = await createCase();
        const second = await addRequest(first);
        await Promise.all([
          processPendingRefundsBatch(),
          processPendingRefundsBatch(),
          processPendingRefundsBatch(),
        ]);
        await processPendingRefundsBatch(); // SKIP LOCKED may send every racing worker home early.
        assert.deepEqual([await statusOf(first), await statusOf(second)].sort(), ['EXHAUSTED', 'SUCCEEDED']);
        await assertPaid(first, 10_000);
      }
      assert.equal(gatewayCalls.length, 40, 'The losing request must never reach the provider');
    });

    await runCase('[GENUINE MYSQL CONCURRENCY] six partial refunds of 30.00 at once: only three are paid', async () => {
      for (let round = 0; round < 20; round += 1) {
        const target = await createCase({ amount: '30.00' });
        for (let i = 0; i < 5; i += 1) await addRequest(target, { amount: '30.00' });
        await Promise.all(Array.from({ length: 4 }, () => processPendingRefundsBatch()));
        await processPendingRefundsBatch();
        await assertPaid(target, 9_000);
        assert.equal((await loadPayment(target.paymentId)).status, 'PARTIALLY_REFUNDED');
      }
      assert.equal(gatewayCalls.length, 60);
    });

    await runCase('[LIVE MYSQL] an older request is claimed while a newer one is being sent', async () => {
      const newer = await createCase();
      let answer;
      const answered = new Promise((resolve) => {
        answer = resolve;
      });
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        if (args.idempotencyKey === newer.refund.idempotencyKey) await answered;
        return realRefundPayment(args);
      };
      const claimed = await claimNextRefundRequest();
      const sending = executeClaimedRefundRequest(claimed);
      await waitForCall();
      const older = await addRequest(newer, OLDER);
      try {
        const batch = await processPendingRefundsBatch();
        assert.deepEqual(batch.results.map((r) => r.code), ['OVER_REFUND_REJECTED']);
      } finally {
        answer();
        await sending;
      }
      assert.equal(await statusOf(older), 'EXHAUSTED');
      await assertPaid(newer, 10_000);
    });

    await runCase('[SIMULATED] reply lost, waiting for a retry: its balance is not given away', async () => {
      const first = await createCase();
      mockPaymentGateway.refundPayment = refundThenLoseReply;
      await processPendingRefundsBatch();
      assert.equal(await statusOf(first), 'FAILED');
      const second = await addRequest(first);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(second), 'EXHAUSTED');
      await makeRetryDue(first);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(first), 'SUCCEEDED');
      assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);
      await assertPaid(first, 10_000);
    });

    await runCase('[SIMULATED] definitive failure releases the balance for another refund', async () => {
      const first = await createCase();
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        if (args.idempotencyKey !== first.refund.idempotencyKey) return realRefundPayment(args);
        return { status: 'FAILED', permanent: true };
      };
      await processPendingRefundsBatch();
      assert.equal(await statusOf(first), 'EXHAUSTED');
      await assertPaid(first, 0);
      const second = await addRequest(first);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(second), 'SUCCEEDED');
      await assertPaid(first, 10_000);

      // The failed request cannot be retried on top of it.
      await retryExhaustedRefundRequest({ refundRequestId: first.refund.id });
      await processPendingRefundsBatch();
      await makeCheckDue(first);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(first), 'EXHAUSTED');
      assert.equal(gatewayCalls.length, 2, 'The admin retry must not reach the provider');
      await assertPaid(first, 10_000);
    });

    await runCase('[SIMULATED] unknown outcome keeps the balance until the provider confirms a failure', async () => {
      const first = await createCase(FINAL);
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        if (args.idempotencyKey !== first.refund.idempotencyKey) return realRefundPayment(args);
        throw new Error('ETIMEDOUT');
      };
      await processPendingRefundsBatch();
      await assertAwaitingCheck(first, /no record/);
      mockPaymentGateway.fetchRefundStatus = async (args) => {
        if (args.idempotencyKey !== first.refund.idempotencyKey) return realFetchRefundStatus(args);
        throw new Error('ECONNREFUSED');
      };
      await makeCheckDue(first); // An ended lease must not release the balance either.
      const second = await addRequest(first, OLDER);
      await processPendingRefundsBatch({ batchSize: 1 });
      assert.equal(await statusOf(second), 'EXHAUSTED');
      await processPendingRefundsBatch();
      await assertAwaitingCheck(first, /could not be checked/);
      assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);

      mockPaymentGateway.fetchRefundStatus = async (args) =>
        args.idempotencyKey === first.refund.idempotencyKey ? { status: 'FAILED' } : realFetchRefundStatus(args);
      await makeCheckDue(first);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(first), 'EXHAUSTED');
      await retryExhaustedRefundRequest({ refundRequestId: second.refund.id });
      await processPendingRefundsBatch();
      assert.equal(await statusOf(second), 'SUCCEEDED');
      await assertPaid(first, 10_000);
    });

    await runCase('[SIMULATED] confirmed but not saved: another request cannot use its balance', async () => {
      const first = await createCase();
      const claimed = await claimNextRefundRequest({ leaseMs: 300 });
      interceptPhase('save', () => Promise.reject(connectionLost()));
      await assert.rejects(() => executeClaimedRefundRequest(claimed), { code: 'P1017' });
      prisma.$transaction = realTransaction;
      await makeCheckDue(first);
      const second = await addRequest(first, OLDER);
      await processPendingRefundsBatch({ batchSize: 1 });
      assert.equal(await statusOf(second), 'EXHAUSTED');
      assert.equal(await statusOf(first), 'PROCESSING');
      await processPendingRefundsBatch();
      assert.equal(await statusOf(first), 'SUCCEEDED');
      assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);
      await assertPaid(first, 10_000);
    });

    await runCase('[LIVE MYSQL] partial refunds over time add up, and nothing goes past the total', async () => {
      const target = await createCase({ amount: '30.00' });
      let total = 0;
      for (const amount of [30, 30, 40]) {
        const part = total === 0 ? target : await addRequest(target, { amount: `${amount}.00` });
        await processPendingRefundsBatch();
        total += amount;
        assert.equal(await statusOf(part), 'SUCCEEDED');
        await assertPaid(target, total * 100);
        assert.equal((await loadPayment(target.paymentId)).status, total === 100 ? 'REFUNDED' : 'PARTIALLY_REFUNDED');
      }
      const extra = await addRequest(target, { amount: '1.00' });
      await processPendingRefundsBatch();
      assert.equal(await statusOf(extra), 'EXHAUSTED');
      assert.equal(gatewayCalls.length, 3);
      await assertPaid(target, 10_000);
    });

    await runCase('[LIVE MYSQL] a worker that lost its lease before the check sends nothing', async () => {
      const first = await createCase();
      const stale = await claimNextRefundRequest();
      await prisma.refundRequest.update({
        where: { id: first.refund.id },
        data: { status: 'EXHAUSTED', processingExpiresAt: null },
      });
      const before = await loadRefund(first.refund.id);
      await assert.rejects(() => executeClaimedRefundRequest(stale), { code: 'REFUND_LEASE_LOST' });
      assert.deepEqual(await loadRefund(first.refund.id), before);
      assert.equal(gatewayCalls.length, 0);
      await assertPaid(first, 0);
    });

    // The one pair the app itself can create: a void from cancelling an authorized payment, then
    // a refund because the payment was captured late.
    for (const voided of [false, true]) {
      await runCase(`[SIMULATED] void with a lost reply, then a late capture: void ${voided ? 'went' : 'did not go'} through`, async () => {
        const target = await createCase({ type: 'VOID_RELEASE' });
        const setStatus = (status) => prisma.payment.update({ where: { id: target.paymentId }, data: { status } });
        const realVoid = mockPaymentGateway.voidAuthorization;
        mockPaymentGateway.voidAuthorization = async (args) => {
          if (voided) await realVoid.call(mockPaymentGateway, args);
          throw new Error('ETIMEDOUT');
        };
        try {
          await setStatus('AUTHORIZED');
          await processPendingRefundsBatch();
          assert.equal(await statusOf(target), 'FAILED');
          await setStatus('CAPTURED');
          const refund = await addRequest(target);
          await processPendingRefundsBatch();
          const waiting = await loadRefund(refund.refund.id);
          assert.equal(waiting.status, 'FAILED', 'It must wait, not be given up');
          assert.equal(waiting.attempts, 0, 'Waiting must not use an attempt');
          assert.ok(waiting.nextRetryAt.getTime() > Date.now() + 25_000);

          await makeRetryDue(target);
          await processPendingRefundsBatch();
          if (!voided) {
            await makeCheckDue(target);
            await processPendingRefundsBatch();
          }
          assert.equal(await statusOf(target), voided ? 'PROCESSING' : 'EXHAUSTED');
          assert.equal(gatewayCalls.length, 0);
          await makeRetryDue(refund);
          await processPendingRefundsBatch();
          assert.equal(await statusOf(refund), voided ? 'FAILED' : 'SUCCEEDED');
          assert.equal(gatewayCalls.length, voided ? 0 : 1);
          if (!voided) await assertPaid(target, 10_000);
        } finally {
          mockPaymentGateway.voidAuthorization = realVoid;
        }
      });
    }

    // -------------------------------------------------------------------------
    console.log('Competing admin retries. One is paid, the other waits and never goes past the total');

    const adminRetry = (target) => retryExhaustedRefundRequest({ refundRequestId: target.refund.id });
    /** The provider rejects this request for good; everything else is refunded normally. */
    const rejectOnly = (...targets) => async (args) => {
      gatewayCalls.push(args.idempotencyKey);
      if (targets.some((t) => t.refund.idempotencyKey === args.idempotencyKey)) {
        return { status: 'FAILED', permanent: true };
      }
      return realRefundPayment(args);
    };
    /** Two full refunds on one payment that the provider has both definitively rejected. */
    async function createTwoRejected() {
      const first = await createCase(OLDER);
      const second = await addRequest(first);
      mockPaymentGateway.refundPayment = rejectOnly(first, second);
      await processPendingRefundsBatch();
      assert.deepEqual([await statusOf(first), await statusOf(second)], ['EXHAUSTED', 'EXHAUSTED']);
      gatewayCalls = [];
      mockPaymentGateway.refundPayment = rejectOnly();
      return [first, second];
    }
    /** Brings every waiting refund of the payment forward. Only call it while no worker is running. */
    const makeAllDue = async ({ paymentId }) => {
      const due = new Date(Date.now() - 1_000);
      await prisma.refundRequest.updateMany({ where: { paymentId, status: 'FAILED' }, data: { nextRetryAt: due } });
      await prisma.refundRequest.updateMany({
        where: { paymentId, status: 'PROCESSING' },
        data: { processingExpiresAt: due },
      });
    };
    /** Runs the worker, one wait after another, until every refund of the payment is settled. */
    async function settleAll(target) {
      const unsettled = { paymentId: target.paymentId, status: { notIn: ['SUCCEEDED', 'EXHAUSTED'] } };
      for (let i = 0; i < 12; i += 1) {
        await makeAllDue(target);
        await processPendingRefundsBatch();
        if ((await prisma.refundRequest.count({ where: unsettled })) === 0) return;
      }
      assert.fail('The refunds were never settled');
    }
    async function assertWaiting(target) {
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'FAILED', 'It must stay retryable');
      assert.equal(row.attempts, 1, 'Waiting must not use an attempt');
      assert.match(row.lastError, /Waiting for another refund or void/);
      assert.ok(row.nextRetryAt.getTime() > Date.now() + 25_000);
    }

    await runCase('[GENUINE MYSQL CONCURRENCY] both retried and processed at once, 60 rounds', async () => {
      for (let round = 0; round < 60; round += 1) {
        const attempts = round % 2 ? 5 : 1; // With and without attempts left.
        const first = await createCase({ status: 'EXHAUSTED', attempts });
        const second = await addRequest(first, { status: 'EXHAUSTED', attempts });
        await Promise.all([
          adminRetry(first),
          adminRetry(second),
          processPendingRefundsBatch(),
          processPendingRefundsBatch(),
          processPendingRefundsBatch(),
        ]);
        await Promise.all([processPendingRefundsBatch(), processPendingRefundsBatch()]);
        await processPendingRefundsBatch();
        await assertPaid(first, 10_000);
        const other = (await statusOf(first)) === 'SUCCEEDED' ? second : first;
        if ((await statusOf(other)) === 'FAILED') {
          await makeRetryDue(other);
          await processPendingRefundsBatch();
        }
        const row = await loadRefund(other.refund.id);
        assert.equal(row.status, 'EXHAUSTED');
        assert.match(row.lastError, /^Cannot refund payment in REFUNDED status\.$/);
        assert.equal(gatewayCalls.length, round + 1);
        await assertPaid(first, 10_000);
      }
    });

    await runCase('[GENUINE MYSQL CONCURRENCY] 60.00, 60.00 and 40.00 retried at once: 100.00 is paid', async () => {
      for (let round = 0; round < 20; round += 1) {
        const exhausted = { status: 'EXHAUSTED', attempts: 1 };
        const target = await createCase({ ...exhausted, amount: '60.00' });
        const all = [
          target,
          await addRequest(target, { ...exhausted, amount: '60.00' }),
          await addRequest(target, { ...exhausted, amount: '40.00' }),
        ];
        await Promise.all([...all.map(adminRetry), processPendingRefundsBatch(), processPendingRefundsBatch()]);
        await Promise.all(Array.from({ length: 3 }, () => processPendingRefundsBatch()));
        await processPendingRefundsBatch();
        await prisma.refundRequest.updateMany({
          where: { paymentId: target.paymentId, status: 'FAILED' },
          data: { nextRetryAt: new Date(Date.now() - 1_000) },
        });
        await processPendingRefundsBatch();
        await assertPaid(target, 10_000);
        const statuses = await Promise.all(all.map(statusOf));
        assert.deepEqual(statuses.sort(), ['EXHAUSTED', 'SUCCEEDED', 'SUCCEEDED']);
      }
    });

    await runCase('[LIVE MYSQL] first retry is being sent: the second waits, then is refused once it is paid', async () => {
      const [first, second] = await createTwoRejected();
      await Promise.all([adminRetry(first), adminRetry(second)]);
      let answer;
      const answered = new Promise((resolve) => {
        answer = resolve;
      });
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        await answered;
        return realRefundPayment(args);
      };
      const claimed = await claimNextRefundRequest();
      assert.equal(claimed.refundRequest.id, first.refund.id);
      const sending = executeClaimedRefundRequest(claimed);
      try {
        await waitForCall();
        for (let i = 0; i < 3; i += 1) {
          await processPendingRefundsBatch();
          await assertWaiting(second);
          await makeRetryDue(second);
        }
        await adminRetry(second); // Asking again must not get it past the check.
        await processPendingRefundsBatch();
        await assertWaiting(second);
      } finally {
        answer();
        await sending;
      }
      assert.equal(await statusOf(first), 'SUCCEEDED');
      await makeRetryDue(second);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(second), 'EXHAUSTED');
      assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);
      await assertPaid(first, 10_000);
    });

    await runCase('[LIVE MYSQL] first retry definitively fails again: the second is paid', async () => {
      const [first, second] = await createTwoRejected();
      mockPaymentGateway.refundPayment = rejectOnly(first);
      // The provider's own record of the rejection, so that it is final at once.
      mockPaymentGateway.fetchRefundStatus = async (args) => {
        if (args.idempotencyKey === first.refund.idempotencyKey) return { status: 'FAILED' };
        return realFetchRefundStatus(args);
      };
      await Promise.all([adminRetry(first), adminRetry(second)]);
      const claims = [await claimNextRefundRequest(), await claimNextRefundRequest()];
      assert.deepEqual(claims.map((c) => c.refundRequest.id), [first.refund.id, second.refund.id]);
      assert.equal((await executeClaimedRefundRequest(claims[0])).status, 'EXHAUSTED');
      assert.equal((await executeClaimedRefundRequest(claims[1])).status, 'SUCCEEDED');
      assert.equal(await statusOf(first), 'EXHAUSTED');
      assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey, second.refund.idempotencyKey]);
      await assertPaid(first, 10_000);
    });

    await runCase('[SIMULATED] first retry has an unknown outcome: the second stays blocked until it is settled', async () => {
      const [first, second] = await createTwoRejected();
      await Promise.all([adminRetry(first), adminRetry(second)]);
      mockPaymentGateway.refundPayment = refundThenLoseReply;
      const claimed = await claimNextRefundRequest();
      await executeClaimedRefundRequest(claimed);
      assert.equal(await statusOf(first), 'FAILED');
      assert.equal((await loadRefund(first.refund.id)).lastError, 'ETIMEDOUT');

      await processPendingRefundsBatch();
      await assertWaiting(second);
      await adminRetry(first); // Retrying an unknown refund must not release its balance.
      await makeRetryDue(second);
      const claimedAgain = await claimNextRefundRequest();
      assert.equal(claimedAgain.refundRequest.id, first.refund.id);
      await processPendingRefundsBatch({ batchSize: 1 });
      await assertWaiting(second);

      assert.equal((await executeClaimedRefundRequest(claimedAgain)).status, 'SUCCEEDED');
      await makeRetryDue(second);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(second), 'EXHAUSTED');
      assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);
      await assertPaid(first, 10_000);
    });

    await runCase('[GENUINE MYSQL CONCURRENCY] admin retry overlaps the balance check of a stalled worker', async () => {
      const [first, second] = await createTwoRejected();
      await Promise.all([adminRetry(first), adminRetry(second)]);
      const stalled = await claimNextRefundRequest({ leaseMs: 50 });
      const other = await claimNextRefundRequest();
      assert.deepEqual([stalled, other].map((c) => c.refundRequest.id), [first.refund.id, second.refund.id]);
      await sleep(100); // The first worker's lease has ended, but nobody has taken over.

      let answer;
      const answered = new Promise((resolve) => {
        answer = resolve;
      });
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        if (args.idempotencyKey === first.refund.idempotencyKey) await answered;
        return realRefundPayment(args);
      };
      let overlapping;
      prisma.$transaction = (fn, options) => {
        prisma.$transaction = realTransaction; // Only the balance check is held open.
        return realTransaction(async (tx) => {
          const result = await fn(tx);
          overlapping = adminRetry(first).then(
            () => null,
            (err) => err,
          );
          await sleep(500); // Long enough for the retry to read, or to wait for the lock.
          return result;
        }, options);
      };
      const sending = executeClaimedRefundRequest(stalled).then(
        () => null,
        (err) => err,
      );
      try {
        await waitForCall();
        assert.equal(await overlapping, null);
        assert.equal((await loadRefund(first.refund.id)).processedAt, null, 'It must stay reserved');
        assert.equal((await executeClaimedRefundRequest(other)).status, 'FAILED');
        await assertWaiting(second);
      } finally {
        answer();
        await sending;
      }
      assert.equal((await sending)?.code, 'REFUND_LEASE_LOST');
      await processPendingRefundsBatch();
      assert.equal(await statusOf(first), 'SUCCEEDED');
      await makeRetryDue(second);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(second), 'EXHAUSTED');
      assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);
      await assertPaid(first, 10_000);
    });

    await runCase('[SIMULATED] brief outages before any call do not make two retries block each other', async () => {
      const [first, second] = await createTwoRejected();
      await Promise.all([adminRetry(first), adminRetry(second)]);
      const firstClaim = await claimNextRefundRequest();
      const secondClaim = await claimNextRefundRequest();
      prisma.$transaction = () => Promise.reject(connectionLost());
      assert.equal((await executeClaimedRefundRequest(firstClaim)).status, 'FAILED');
      prisma.$transaction = realTransaction;
      const liveFetch = mockPaymentGateway.fetchRefundStatus;
      mockPaymentGateway.fetchRefundStatus = async () => {
        throw new Error('ECONNREFUSED');
      };
      assert.equal((await executeClaimedRefundRequest(secondClaim)).status, 'FAILED');
      mockPaymentGateway.fetchRefundStatus = liveFetch;
      assert.equal(gatewayCalls.length, 0);

      await makeRetryDue(first);
      await makeRetryDue(second);
      await processPendingRefundsBatch();
      assert.deepEqual([await statusOf(first), await statusOf(second)], ['SUCCEEDED', 'EXHAUSTED']);
      assert.equal(gatewayCalls.length, 1);
      await assertPaid(first, 10_000);
    });

    // -------------------------------------------------------------------------
    console.log('Cleared retries. Text from the provider can never release a reserved balance');

    const COLLIDING_TEXT = 'Retrying after a confirmed failure.';
    for (const [name, error, firstStatus] of [
      ['an unclear error', new Error(`${COLLIDING_TEXT} Upstream timeout.`), 'FAILED'],
      ['a definitive rejection', Object.assign(new Error(COLLIDING_TEXT), { permanent: true }), 'PROCESSING'],
    ]) {
      await runCase(`[SIMULATED] ${name} that starts with the old marker text keeps its balance`, async () => {
        const first = await createCase(OLDER);
        mockPaymentGateway.refundPayment = async (args) => {
          gatewayCalls.push(args.idempotencyKey);
          const paid = await realRefundPayment(args); // The money moves, whatever the error says.
          if (args.idempotencyKey === first.refund.idempotencyKey) throw error;
          return paid;
        };
        const liveFetch = mockPaymentGateway.fetchRefundStatus;
        mockPaymentGateway.fetchRefundStatus = async () => {
          throw new Error('ECONNREFUSED');
        };
        await processPendingRefundsBatch();
        const row = await loadRefund(first.refund.id);
        assert.equal(row.status, firstStatus);
        assert.ok(row.lastError.includes(COLLIDING_TEXT), 'The provider text is stored');
        assert.equal(row.processedAt, null);

        const second = await addRequest(first);
        await processPendingRefundsBatch();
        assert.equal(await statusOf(second), 'EXHAUSTED');
        if (firstStatus === 'FAILED') {
          await adminRetry(first); // A retry must not turn the text into a cleared state either.
          assert.equal((await loadRefund(first.refund.id)).processedAt, null);
          await adminRetry(second);
          await processPendingRefundsBatch();
          assert.equal(await statusOf(second), 'FAILED', 'It must wait for the first refund');
        }
        assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);

        mockPaymentGateway.fetchRefundStatus = liveFetch;
        await settleAll(first);
        assert.deepEqual([await statusOf(first), await statusOf(second)], ['SUCCEEDED', 'EXHAUSTED']);
        assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);
        await assertPaid(first, 10_000);
      });
    }

    await runCase('[SIMULATED] an error that reads like a provider confirmation does not count as one', async () => {
      const first = await createCase({ attempts: 3 });
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        throw new Error('Provider confirmed this refund');
      };
      await processPendingRefundsBatch({ batchSize: 1 });
      assert.match((await loadRefund(first.refund.id)).lastError, /^Provider confirmed this refund/);
      await settleAll(first);
      assert.equal(await statusOf(first), 'EXHAUSTED');
      assert.equal(gatewayCalls.length, 2);
      await assertPaid(first, 0);
    });

    // -------------------------------------------------------------------------
    console.log('Stalled refunds. Two that block each other recover without giving up a balance too early');

    /** Two full refunds whose workers stopped. Nobody knows yet whether the provider paid them. */
    async function createTwoStalled() {
      const stalled = { status: 'PROCESSING', attempts: 1, processingExpiresAt: new Date(Date.now() - 1_000) };
      const first = await createCase({ ...OLDER, ...stalled });
      return [first, await addRequest(first, stalled)];
    }
    async function assertReserved(target) {
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'PROCESSING', 'One missing record must not release its balance');
      assert.equal(row.processedAt, null);
      assert.deepEqual([row.attempts, row.maxAttempts], [1, 5], 'Checking must not use an attempt');
      assert.ok(row.processingExpiresAt.getTime() > Date.now() + 25_000);
    }

    await runCase('[GENUINE MYSQL CONCURRENCY] both stalled, both retried again and again, 40 rounds', async () => {
      for (let round = 0; round < 40; round += 1) {
        const pair = await createTwoStalled();
        const askAll = () =>
          Promise.all([...pair, ...pair].map((target) =>
            adminRetry(target).catch((err) => {
              if (!['INVALID_REFUND_STATE', 'REFUND_REQUEST_BUSY'].includes(err.code)) throw err;
            })));
        for (let i = 0; i < 4; i += 1) {
          await Promise.all([askAll(), processPendingRefundsBatch(), processPendingRefundsBatch(), processPendingRefundsBatch()]);
          await makeAllDue(pair[0]);
        }
        await settleAll(pair[0]);
        assert.deepEqual([await statusOf(pair[0]), await statusOf(pair[1])].sort(), ['EXHAUSTED', 'SUCCEEDED']);
        assert.equal(gatewayCalls.length, round + 1, 'Exactly one provider call for each pair');
        await assertPaid(pair[0], 10_000);
      }
    });

    await runCase('[LIVE MYSQL] both stalled: released after two separate checks, then one is paid', async () => {
      const [first, second] = await createTwoStalled();
      await Promise.all([adminRetry(first), adminRetry(second)]);
      await processPendingRefundsBatch();
      await assertReserved(first);
      await assertReserved(second);
      assert.equal(gatewayCalls.length, 0);

      await makeAllDue(first);
      await processPendingRefundsBatch({ batchSize: 1 });
      await assertWaiting(first);
      assert.ok((await loadRefund(first.refund.id)).processedAt, 'Confirmed failure: cleared to be sent');
      await processPendingRefundsBatch();
      assert.equal(await statusOf(second), 'SUCCEEDED');
      await makeRetryDue(first);
      await processPendingRefundsBatch();
      const row = await loadRefund(first.refund.id);
      assert.equal(row.status, 'EXHAUSTED');
      assert.equal(row.processedAt, null);
      assert.equal(row.lastError, 'Cannot refund payment in REFUNDED status.');
      assert.deepEqual(gatewayCalls, [second.refund.idempotencyKey]);
      await assertPaid(first, 10_000);
    });

    await runCase('[SIMULATED] both stalled, the one sent first definitively fails: the other is paid', async () => {
      const [first, second] = await createTwoStalled();
      await Promise.all([adminRetry(first), adminRetry(second)]);
      await processPendingRefundsBatch();
      mockPaymentGateway.refundPayment = rejectOnly(second);
      await makeAllDue(first);
      await processPendingRefundsBatch({ batchSize: 1 });
      await assertWaiting(first);
      mockPaymentGateway.fetchRefundStatus = async (args) =>
        args.idempotencyKey === second.refund.idempotencyKey && gatewayCalls.length > 0
          ? { status: 'FAILED' }
          : realFetchRefundStatus(args);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(second), 'EXHAUSTED');
      await makeRetryDue(first);
      await processPendingRefundsBatch();
      assert.equal(await statusOf(first), 'SUCCEEDED');
      assert.deepEqual(gatewayCalls, [second.refund.idempotencyKey, first.refund.idempotencyKey]);
      await assertPaid(first, 10_000);
    });

    for (const answer of ['PENDING', 'unreachable']) {
      await runCase(`[SIMULATED] both stalled, one stays unknown (${answer}): the other never gets its balance`, async () => {
        const [first, second] = await createTwoStalled();
        const liveFetch = mockPaymentGateway.fetchRefundStatus;
        mockPaymentGateway.fetchRefundStatus = async (args) => {
          if (args.idempotencyKey !== first.refund.idempotencyKey) return realFetchRefundStatus(args);
          if (answer === 'PENDING') return { status: 'PENDING' };
          throw new Error('ECONNREFUSED');
        };
        for (let i = 0; i < 8; i += 1) {
          for (const target of [first, second]) {
            await adminRetry(target).catch((err) => assert.equal(err.code, 'INVALID_REFUND_STATE'));
          }
          await Promise.all([processPendingRefundsBatch(), processPendingRefundsBatch()]);
          await processPendingRefundsBatch();
          const row = await loadRefund(first.refund.id);
          assert.notEqual(row.status, 'EXHAUSTED');
          assert.equal(row.processedAt, null, 'An unknown outcome keeps its balance');
          await makeAllDue(first);
        }
        await processPendingRefundsBatch();
        await assertWaiting(second);
        assert.equal(gatewayCalls.length, 0);

        // The stalled call had gone through after all.
        await realRefundPayment({
          idempotencyKey: first.refund.idempotencyKey,
          providerPaymentId: 'mock_pay',
          amountPaise: 10_000,
        });
        mockPaymentGateway.fetchRefundStatus = liveFetch;
        await settleAll(first);
        assert.deepEqual([await statusOf(first), await statusOf(second)], ['SUCCEEDED', 'EXHAUSTED']);
        assert.equal(gatewayCalls.length, 0, 'Neither refund may be sent again');
        await assertPaid(first, 10_000);
      });
    }

    await runCase('[SIMULATED] stalled call completes between the two checks: recorded, not released', async () => {
      const [first, second] = await createTwoStalled();
      await Promise.all([adminRetry(first), adminRetry(second)]);
      await processPendingRefundsBatch();
      await assertReserved(first);
      await realRefundPayment({
        idempotencyKey: first.refund.idempotencyKey,
        providerPaymentId: 'mock_pay',
        amountPaise: 10_000,
      });
      await settleAll(first);
      assert.deepEqual([await statusOf(first), await statusOf(second)], ['SUCCEEDED', 'EXHAUSTED']);
      assert.equal(gatewayCalls.length, 0);
      await assertPaid(first, 10_000);
    });

    /** The final call times out, then the provider gives these answers, one for each check. */
    async function timeOutThenAnswer(answers) {
      const first = await createCase({ ...FINAL, ...OLDER });
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        if (args.idempotencyKey === first.refund.idempotencyKey) throw new Error('ETIMEDOUT');
        return realRefundPayment(args);
      };
      mockPaymentGateway.fetchRefundStatus = async (args) => {
        const answer = gatewayCalls.length === 0 ? 'no record' : answers.shift();
        if (answer === 'unreachable') throw new Error('ECONNREFUSED');
        return answer === 'PENDING' ? { status: 'PENDING' } : realFetchRefundStatus(args);
      };
      const statuses = [];
      const checks = answers.length; // Fixed, so a worker that gives up early fails and never hangs.
      while (statuses.length < checks) {
        if (statuses.length > 0) await makeCheckDue(first);
        await processPendingRefundsBatch();
        statuses.push(await statusOf(first));
      }
      return [first, statuses];
    }

    for (const unclear of ['unreachable', 'PENDING']) {
      await runCase(`[SIMULATED] first check ${unclear}, then one "no record": still reserved when the late call arrives`, async () => {
        const [first, statuses] = await timeOutThenAnswer([unclear, 'no record']);
        assert.deepEqual(statuses, ['PROCESSING', 'PROCESSING'], 'One "no record" must not release it');
        const second = await addRequest(first);
        await processPendingRefundsBatch();
        assert.equal(await statusOf(second), 'EXHAUSTED');
        await realRefundPayment({
          idempotencyKey: first.refund.idempotencyKey,
          providerPaymentId: 'mock_pay',
          amountPaise: 10_000,
        });
        await settleAll(first);
        assert.equal(await statusOf(first), 'SUCCEEDED');
        assert.deepEqual(gatewayCalls, [first.refund.idempotencyKey]);
        await assertPaid(first, 10_000);
      });
    }

    await runCase('[SIMULATED] only two "no record" answers give a refund up', async () => {
      for (const [answers, last] of [
        [['no record', 'no record'], 'EXHAUSTED'],
        [['unreachable', 'unreachable', 'no record', 'no record'], 'EXHAUSTED'],
        [['no record', 'unreachable', 'no record'], 'EXHAUSTED'],
        [['no record', 'PENDING', 'no record'], 'PROCESSING'],
        [['no record', 'PENDING', 'no record', 'no record'], 'EXHAUSTED'],
      ]) {
        const label = answers.join(', ');
        gatewayCalls = [];
        const [first, statuses] = await timeOutThenAnswer([...answers]);
        assert.ok(statuses.slice(0, -1).every((status) => status === 'PROCESSING'), label);
        assert.equal(statuses.at(-1), last, label);
        assert.equal(gatewayCalls.length, 1, label);
        await assertPaid(first, 0);
        await prisma.refundRequest.deleteMany({ where: { paymentId: first.paymentId } });
      }
    });

    // The claim holds index locks that the balance check of another request needs.
    await runCase('[GENUINE MYSQL CONCURRENCY] claims and balance checks on one payment never block each other, 60 rounds', async () => {
      let slowestMs = 0;
      for (let round = 0; round < 60; round += 1) {
        const target = await createCase({ amount: '30.00' });
        for (let i = 0; i < 5; i += 1) await addRequest(target, { amount: '30.00' });
        const startedAt = Date.now();
        await Promise.all(Array.from({ length: 4 }, () => processPendingRefundsBatch()));
        slowestMs = Math.max(slowestMs, Date.now() - startedAt);
        await processPendingRefundsBatch();
        await assertPaid(target, 9_000);
      }
      console.log(`        slowest round: ${slowestMs}ms`);
      assert.ok(slowestMs < 1_000, `A round took ${slowestMs}ms`);
      assert.equal(logs.some((line) => /giving up/.test(line)), false);
    });

    // -------------------------------------------------------------------------
    console.log('Lock timeouts. A row that stays locked never leaves a refund or the pool in a bad state');

    /** Keeps one row locked until `release` is called, for at most 8 seconds. */
    async function holdRowLock(table, id) {
      let release;
      let locked;
      const released = new Promise((resolve) => {
        release = resolve;
      });
      const isLocked = new Promise((resolve) => {
        locked = resolve;
      });
      const done = realTransaction(
        async (tx) => {
          await tx.$queryRawUnsafe(`SELECT id FROM ${table} WHERE id = ? FOR UPDATE`, id);
          locked();
          await Promise.race([released, sleep(8_000)]);
        },
        { timeout: 30_000 },
      );
      await Promise.race([isLocked, done]);
      return () => {
        release();
        return done;
      };
    }
    /**
     * Uses every pooled connection and returns each error or wrong answer. The query text stays
     * the same, because a connection that is out of step only shows it on a query it has run before.
     */
    const poolProblems = async (client = prisma) => {
      const problems = [];
      for (let round = 0; round < 3; round += 1) {
        await Promise.all(Array.from({ length: 30 }, async (_, i) => {
          const asked = round * 30 + i;
          const got = await client.$queryRaw`SELECT CAST(${asked} AS SIGNED) AS n`.then(
            (rows) => (rows[0] ? Number(rows[0].n) : 'nothing'),
            (err) => err.code || err.name,
          );
          if (got !== asked) problems.push(`asked ${asked}, got ${got}`);
        }));
      }
      return problems;
    };

    for (const table of ['refund_requests', 'payments']) {
      await runCase(`[GENUINE MYSQL LOCK] admin retry while its row in ${table} is locked past the transaction limit`, async () => {
        const target = await createCase({ status: 'EXHAUSTED', attempts: 1, lastError: 'Declined' });
        const before = await loadRefund(target.refund.id);
        assert.deepEqual(await poolProblems(), []);
        const release = await holdRowLock(table, table === 'payments' ? target.paymentId : target.refund.id);
        const startedAt = Date.now();
        let err;
        try {
          err = await adminRetry(target).then(
            () => null,
            (e) => e,
          );
          const elapsedMs = Date.now() - startedAt;
          console.log(`        admin retry failed with ${err?.code} after ${elapsedMs}ms`);
          assert.deepEqual(await poolProblems(), [], 'No connection may be lost');
          await sleep(Math.max(0, 6_000 - elapsedMs)); // Past the default limit of 5 seconds.
          assert.deepEqual(await poolProblems(), []);
          assert.deepEqual(await loadRefund(target.refund.id), before, 'Nothing may change');
          assert.ok(elapsedMs < 5_000, `It must give up before the transaction limit: ${elapsedMs}ms`);
        } finally {
          await release();
        }
        assert.ok(err instanceof AppError);
        assert.equal(err.code, 'REFUND_REQUEST_BUSY');
        assert.equal(err.statusCode, 409);
        assert.deepEqual(await loadRefund(target.refund.id), before);

        assert.equal((await adminRetry(target)).refundRequest.status, 'PENDING');
        await processPendingRefundsBatch();
        assert.deepEqual(await poolProblems(), []);
        assert.equal(gatewayCalls.length, 1);
        await assertRefundedOnce(target);
      });
    }

    await runCase('[GENUINE MYSQL LOCK] claim while a payment is locked: other refunds are paid, this one is unchanged', async () => {
      const target = await createCase(OLDER);
      const others = [await createCase(), await createCase()];
      assert.deepEqual(await poolProblems(), []);
      const before = await loadRefund(target.refund.id);
      const release = await holdRowLock('payments', target.paymentId);
      const startedAt = Date.now();
      try {
        const batch = await processPendingRefundsBatch();
        assert.deepEqual(batch.results.map((r) => r.id), others.map((other) => other.refund.id));
        assert.ok(batch.results.every((r) => r.status === 'SUCCEEDED'));
        assert.equal(await claimNextRefundRequest(), null);
        assert.ok(Date.now() - startedAt < 3_000);
        assert.deepEqual(await loadRefund(target.refund.id), before);
        await sleep(Math.max(0, 6_000 - (Date.now() - startedAt)));
      } finally {
        await release();
      }
      assert.deepEqual(await poolProblems(), [], 'Every connection must still give the right answers');
      gatewayCalls = [];
      await processPendingRefundsBatch();
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[GENUINE MYSQL LOCK] settling a rejected refund while the payment is locked for 6 seconds', async () => {
      const target = await createCase();
      assert.deepEqual(await poolProblems(), []);
      let release;
      mockPaymentGateway.refundPayment = async (args) => {
        gatewayCalls.push(args.idempotencyKey);
        release = await holdRowLock('payments', target.paymentId);
        return { status: 'FAILED', permanent: true };
      };
      const settling = processPendingRefundsBatch();
      await sleep(6_000);
      await release();
      assert.equal((await settling).results[0].status, 'EXHAUSTED');
      assert.deepEqual(await poolProblems(), [], 'Every connection must still give the right answers');
      assert.equal(await statusOf(target), 'EXHAUSTED');
      await assertNotRefunded(target);
    });

    for (const [phase, table] of [
      ['balance check', 'payments'],
      ['result save', 'payments'],
      ['result save', 'orders'],
    ]) {
      await runCase(`[GENUINE MYSQL LOCK] ${phase} finds its row in ${table} locked for 6 seconds: sent and recorded once`, async () => {
        const target = await createCase();
        assert.deepEqual(await poolProblems(), []);
        const claimed = await claimNextRefundRequest();
        let release;
        if (phase === 'balance check') {
          release = await holdRowLock('payments', target.paymentId);
        } else {
          mockPaymentGateway.refundPayment = async (args) => {
            gatewayCalls.push(args.idempotencyKey);
            const result = await realRefundPayment(args);
            release = await holdRowLock(table, table === 'orders' ? target.orderId : target.paymentId);
            return result;
          };
        }
        const sending = executeClaimedRefundRequest(claimed);
        await sleep(6_000);
        assert.equal(gatewayCalls.length, phase === 'balance check' ? 0 : 1);
        await release();
        assert.equal((await sending).status, 'SUCCEEDED');
        const problems = await poolProblems();
        assert.deepEqual(problems, [], 'Every connection must still give the right answers');
        assert.equal(logs.some((line) => /code=P2028/.test(line)), false, 'No transaction may time out');
        assert.equal(gatewayCalls.length, 1);
        await assertRefundedOnce(target);
      });
    }

    // The worker avoids this situation, but other code can still run into it. With Prisma 6.19.3
    // and its default statement cache the connection then keeps giving wrong answers, so the first
    // case fails until the shared client runs with statement_cache_size=0.
    for (const settings of ['the connection settings of the app', 'statement_cache_size=0']) {
      await runCase(`[GENUINE MYSQL TIMEOUT] P2028 in any other transaction: the pool recovers by itself with ${settings}`, async () => {
        const target = await createCase({ status: 'EXHAUSTED', attempts: 1 });
        let client = prisma;
        if (settings === 'statement_cache_size=0') {
          const url = new URL(process.env.DATABASE_URL);
          url.searchParams.set('statement_cache_size', '0');
          client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
        }
        const release = await holdRowLock('refund_requests', target.refund.id);
        try {
          assert.deepEqual(await poolProblems(client), []);
          const timeout = await client.$transaction(async (tx) => {
            await tx.refundRequest.update({ where: { id: target.refund.id }, data: { status: 'PENDING' } });
          }).then(
            () => null,
            (e) => e,
          );
          await release();
          assert.equal(timeout?.code, 'P2028');
          const problems = await poolProblems(client);
          console.log(`        after the timeout: ${problems.slice(0, 4).join('; ') || 'no problem'} (${problems.length} of 90)`);
          assert.ok(problems.every((problem) => problem.endsWith('got P1017')), 'Never a wrong answer');
          assert.ok(problems.length <= 1, 'At most the one lost connection');
          assert.deepEqual(await poolProblems(client), [], 'The pool must have replaced it');
          assert.equal(await statusOf(target), 'EXHAUSTED', 'The timed-out write must not be applied');
          await adminRetry(target);
          await processPendingRefundsBatch();
          await assertRefundedOnce(target);
        } finally {
          await release();
          // Closes the connections, so that a bad one cannot disturb the cases after this one.
          await client.$disconnect();
        }
      });
    }

    // -------------------------------------------------------------------------
    console.log('Classification. Only real database errors are handled as database failures');

    const known = (code, meta) =>
      new Prisma.PrismaClientKnownRequestError(`Injected ${code}`, { code, clientVersion: 'test', meta });
    const unknownRequest = (message) =>
      new Prisma.PrismaClientUnknownRequestError(message, { clientVersion: 'test' });

    for (const makeError of [
      ...['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034', 'P2037'].map((c) => () => known(c)),
      ...['1040', '1053', '1205', '1213', '2006', '2013'].map((code) => () => known('P2010', { code })),
      () => new Prisma.PrismaClientInitializationError('Injected', 'test', 'P1001'),
      () => unknownRequest('Connection reset by peer (os error 104)'),
    ]) {
      const { name, code, errorCode, meta } = makeError();
      await runCase(`[SIMULATED] transient, save is retried: ${name} ${code || errorCode || ''} ${meta?.code || ''}`, async () => {
        const target = await createCase(FINAL);
        const claimed = await claimNextRefundRequest();
        const state = interceptPhase('save', ({ call, fn, options }) =>
          call === 1 ? Promise.reject(makeError()) : realTransaction(fn, options),
        );
        assert.equal((await executeClaimedRefundRequest(claimed)).status, 'SUCCEEDED');
        assert.equal(state.calls, 2);
        assert.equal(gatewayCalls.length, 1);
        await assertRefundedOnce(target);
      });
    }

    for (const [makeError, logPattern] of [
      [() => known('P2002'), /code=P2002$/],
      [() => known('P2010', { code: '1064' }), /code=P2010$/],
      [() => unknownRequest('Injected engine error'), /code=NONE$/],
      [() => new TypeError('Injected bug'), /error=TypeError message=Injected bug$/],
      [
        () => new Prisma.PrismaClientValidationError('Injected private query data', { clientVersion: 'test' }),
        /error=PrismaClientValidationError code=NONE$/,
      ],
      [() => new Error('Deadlock found when trying to get lock'), /error=Error message=Deadlock found/],
    ]) {
      const { name, code, meta } = makeError();
      await runCase(`[SIMULATED] not transient, save is not retried but recovers: ${name} ${code || ''} ${meta?.code || ''}`, async () => {
        const target = await createCase(FINAL);
        const state = interceptPhase('save', () => Promise.reject(makeError()));
        const batch = await processPendingRefundsBatch({ batchSize: 1 });
        assert.equal(state.calls, 1);
        assert.equal(batch.results[0].status, 'PROCESSING');
        assert.equal(logs.length, 2);
        assert.match(logs[0], /confirmed but not recorded: problem=SAVE_FAILED /);
        assert.match(logs[1], logPattern);
        assert.equal((await loadRefund(target.refund.id)).status, 'PROCESSING');
        await assertNotRefunded(target);

        prisma.$transaction = realTransaction;
        await makeCheckDue(target);
        assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
        assert.equal(gatewayCalls.length, 1, 'Recovery must not send another refund');
        await assertRefundedOnce(target);
      });
    }

    await runCase('[SIMULATED] programming error in the pre-check is not a database failure or a verdict', async () => {
      const target = await createCase();
      const state = interceptPhase('pre-check', ({ call, fn, options }) =>
        // Call 1 is the claim itself; call 2 is the pre-check.
        call === 2 ? Promise.reject(new TypeError('Injected bug')) : realTransaction(fn, options),
      );
      const batch = await processPendingRefundsBatch({ batchSize: 1 });
      assert.equal(state.calls, 2);
      assert.equal(gatewayCalls.length, 0);
      assert.equal(batch.results[0].status, 'PROCESSING');
      assert.equal(logs.length, 1);
      assert.match(logs[0], /error=TypeError message=Injected bug$/);
      const row = await loadRefund(target.refund.id);
      assert.equal(row.status, 'PROCESSING');
      assert.equal(row.lastError, null, 'It must not be recorded as a database error');
      await assertNotRefunded(target);

      prisma.$transaction = realTransaction;
      await makeCheckDue(target);
      assert.equal((await processPendingRefundsBatch()).results[0].status, 'SUCCEEDED');
      assert.equal(gatewayCalls.length, 1);
      await assertRefundedOnce(target);
    });

    await runCase('[SIMULATED] permanent database error in the pre-check: no quick retry, rescheduled', async () => {
      const target = await createCase();
      const claimed = await claimNextRefundRequest();
      const state = interceptPhase('pre-check', () => Promise.reject(known('P2021')));
      const outcome = await executeClaimedRefundRequest(claimed);
      assert.equal(state.calls, 1);
      assert.equal(outcome.status, 'FAILED');
      assert.equal(gatewayCalls.length, 0);
      assert.ok((await loadRefund(target.refund.id)).nextRetryAt);
      await assertNotRefunded(target);
    });

    assert.deepEqual(failures, [], `${failures.length} case(s) failed`);
    console.log('SUCCESS: All refund database failure tests passed (mocked payment gateway only).');
  } finally {
    // Only rows created by this run are removed.
    if (safeToClean) {
      const own = { orderId: { in: createdOrderIds } };
      await prisma.refundRequest.deleteMany({ where: own }).catch(() => {});
      await prisma.payment.deleteMany({ where: own }).catch(() => {});
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }).catch(() => {});
      if (restaurant) await prisma.restaurant.delete({ where: { id: restaurant.id } }).catch(() => {});
      if (customer) await prisma.user.delete({ where: { id: customer.id } }).catch(() => {});
    }
    await disconnectMySQL();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
