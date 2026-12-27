// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedDatabase } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { mockPaymentGateway } from '../src/gateways/mockPayment.gateway.js';
import {
  claimNextRefundRequest,
  executeClaimedRefundRequest,
  processPendingRefundsBatch,
} from '../src/services/refundWorker.service.js';
import { AppError } from '../src/utils/AppError.js';

/**
 * Refund claim deadlock retry tests. Needs a migrated, throwaway MySQL database.
 *
 * [SIMULATED] sections inject Prisma error objects into the client.
 * [GENUINE MYSQL DEADLOCK] sections build a real lock cycle, so InnoDB itself picks the
 * worker as the victim. [GENUINE MYSQL CONCURRENCY] sections race real claims.
 * The payment gateway is always the in-memory mock.
 */

const MAX_ATTEMPTS = 3;
const DEADLOCK_TEXT = 'Deadlock found when trying to get lock; try restarting transaction';

const knownError = (code, meta, message = `Injected ${code}`) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test', meta });
const rawDeadlock = () => knownError('P2010', { code: '1213', message: DEADLOCK_TEXT });
const modelDeadlock = () => knownError('P2034');

const realRefundPayment = mockPaymentGateway.refundPayment.bind(mockPaymentGateway);
const realWarn = console.warn;
const realError = console.error;

/** Runs `fn` while collecting everything the worker logs as a warning or error. */
async function captureLogs(fn) {
  const lines = [];
  const collect = (...args) => lines.push(args.join(' '));
  console.warn = collect;
  console.error = collect;
  try {
    return { result: await fn(), lines };
  } catch (error) {
    return { error, lines };
  } finally {
    console.warn = realWarn;
    console.error = realError;
  }
}

async function runTests() {
  assert.equal(process.env.NODE_ENV, 'test', 'Run this suite with NODE_ENV=test only');
  mockPaymentGateway.reset();
  assert.equal(await connectMySQL(), true, 'MySQL must be connected');
  await claimIsolatedDatabase(getPrismaClient());

  const prisma = getPrismaClient();
  const realTransaction = prisma.$transaction.bind(prisma);
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdOrderIds = [];
  let customer = null;
  let restaurant = null;
  let orderSeq = 0;
  let safeToClean = false;

  const restoreClient = () => {
    prisma.$transaction = realTransaction;
  };

  async function createPaidOrder(amount = '100.00') {
    orderSeq += 1;
    const order = await prisma.order.create({
      data: {
        orderNumber: `RDL-${suffix}-${orderSeq}`,
        customerId: customer.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '10 MG Road, Bengaluru',
        deliveryLat: 12.975,
        deliveryLng: 77.605,
        status: 'CANCELLED',
        subtotalAmount: amount,
        deliveryFee: '0.00',
        taxAmount: '0.00',
        totalAmount: amount,
        payments: {
          create: [
            {
              amount,
              method: 'UPI',
              status: 'CAPTURED',
              provider: 'mock_gateway',
              providerPaymentId: `mock_pay_rdl_${suffix}_${orderSeq}`,
              paidAt: new Date(),
            },
          ],
        },
      },
      include: { payments: true },
    });
    createdOrderIds.push(order.id);
    return { orderId: order.id, paymentId: order.payments[0].id };
  }

  const createRefund = (target, data = {}) =>
    prisma.refundRequest.create({
      data: {
        ...target,
        type: 'REFUND',
        idempotencyKey: `rdl-${suffix}-${crypto.randomUUID()}`,
        amount: '100.00',
        reason: 'Refund deadlock retry test',
        ...data,
      },
    });
  const loadRefund = (id) => prisma.refundRequest.findUnique({ where: { id } });
  const clearRefunds = () =>
    prisma.refundRequest.deleteMany({ where: { orderId: { in: createdOrderIds } } });

  /** Counts provider calls per idempotency key, before the mock's own deduplication. */
  async function withGatewayCounter(fn, respond = realRefundPayment) {
    const calls = new Map();
    mockPaymentGateway.refundPayment = async (args) => {
      calls.set(args.idempotencyKey, (calls.get(args.idempotencyKey) || 0) + 1);
      return respond(args);
    };
    try {
      return { result: await fn(), calls };
    } finally {
      mockPaymentGateway.refundPayment = realRefundPayment;
    }
  }

  /** Makes the first `failures` transactions reject before reaching MySQL. */
  function injectFailures(failures, makeError) {
    const state = { calls: 0, thrown: [] };
    prisma.$transaction = (...args) => {
      state.calls += 1;
      if (state.calls <= failures) {
        const err = makeError();
        state.thrown.push(err);
        return Promise.reject(err);
      }
      return realTransaction(...args);
    };
    return state;
  }

  /**
   * Opens a transaction that InnoDB will not choose as the deadlock victim, because it has
   * many more row changes than the worker. `body` receives the transaction and `ready()`.
   */
  function startHeavyOpponent(historyOrderId, body) {
    let markReady;
    const readyPromise = new Promise((resolve) => {
      markReady = resolve;
    });
    const done = realTransaction(
      async (tx) => {
        await tx.orderStatusHistory.createMany({
          data: Array.from({ length: 200 }, () => ({
            orderId: historyOrderId,
            toStatus: 'CANCELLED',
            actorRole: 'SYSTEM',
          })),
        });
        await body(tx, markReady);
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
    done.catch(() => {});
    return { done, ready: Promise.race([readyPromise, done]) };
  }

  try {
    // claimNextRefundRequest works on the whole table, so refuse to share it with any data.
    assert.equal(
      await prisma.refundRequest.count(),
      0,
      'refund_requests must be empty: use a throwaway database',
    );
    safeToClean = true;

    customer = await prisma.user.create({
      data: {
        email: `rdl_${suffix}@example.com`,
        phone: `+16${Math.floor(1000000000 + Math.random() * 8999999999)}`,
        fullName: 'Refund deadlock test',
        passwordHash: 'not-a-real-hash',
      },
    });
    restaurant = await prisma.restaurant.create({
      data: {
        name: `Refund deadlock ${suffix}`,
        slug: `refund-deadlock-${suffix}`,
        addressLine: '1 MG Road',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
      },
    });

    // ---------------------------------------------------------------------------
    console.log('1. [SIMULATED] Transient deadlock is retried and the next attempt succeeds...');
    for (const [makeError, code] of [
      [rawDeadlock, 'P2010'],
      [modelDeadlock, 'P2034'],
    ]) {
      const target = await createPaidOrder();
      const refund = await createRefund(target);
      const state = injectFailures(1, makeError);
      const startedAt = Date.now();
      const { result, error, lines } = await captureLogs(() =>
        claimNextRefundRequest({ leaseMs: 30_000 }),
      );
      restoreClient();
      assert.equal(error, undefined, `claim ${code} must be retried: ${error?.message}`);
      assert.equal(state.calls, 2);
      assert.equal(result.refundRequest.id, refund.id);
      assert.equal(result.refundRequest.attempts, 1, 'A database retry must not use a refund attempt');
      assert.ok(result.leaseExpiresAt.getTime() >= startedAt + 30_000 + 20, 'Retry must get a fresh lease');

      assert.equal(lines.length, 1);
      assert.match(
        lines[0],
        new RegExp(`operation=claim attempt=1/${MAX_ATTEMPTS} code=${code} delayMs=\\d+$`),
      );
      for (const secret of [refund.idempotencyKey, refund.id, target.paymentId, 'mock_pay']) {
        assert.equal(lines[0].includes(secret), false, 'Retry log must not carry refund or payment data');
      }
      await clearRefunds();
    }

    // ---------------------------------------------------------------------------
    console.log('2. [SIMULATED] Retries stop after the maximum number of attempts...');
    for (const makeError of [rawDeadlock, modelDeadlock]) {
      const refund = await createRefund(await createPaidOrder());
      const state = injectFailures(Infinity, makeError);
      const { error, lines } = await captureLogs(() => claimNextRefundRequest());
      restoreClient();
      assert.equal(state.calls, MAX_ATTEMPTS);
      assert.equal(error, state.thrown.at(-1), 'The original database error must be propagated');
      assert.equal(lines.length, MAX_ATTEMPTS);
      const delays = lines.slice(0, -1).map((line) => Number(/delayMs=(\d+)/.exec(line)[1]));
      assert.ok(delays[0] >= 25 && delays[0] <= 50, `First delay out of range: ${delays[0]}`);
      assert.ok(delays[1] >= 50 && delays[1] <= 100, `Second delay out of range: ${delays[1]}`);
      assert.match(lines.at(-1), /giving up/);

      const untouched = await loadRefund(refund.id);
      assert.equal(untouched.status, 'PENDING');
      assert.equal(untouched.attempts, 0);
      const claimed = await claimNextRefundRequest();
      assert.equal(claimed.refundRequest.id, refund.id, 'The refund must stay claimable at the next poll');
      await clearRefunds();
    }

    // ---------------------------------------------------------------------------
    console.log('3. [SIMULATED] Non-retryable errors are propagated immediately...');
    const refundForErrors = await createRefund(await createPaidOrder());
    for (const makeError of [
      () => knownError('P2010', { code: '1205', message: 'Lock wait timeout exceeded' }),
      () => knownError('P2010', { code: '1064', message: 'SQL syntax' }),
      () => knownError('P2010', undefined),
      () => knownError('P2002', { target: 'idempotencyKey' }),
      () => knownError('P2028'),
      () => knownError('P1001'),
      () => new Prisma.PrismaClientValidationError('Injected validation error', { clientVersion: 'test' }),
      () => new AppError('Order state changed concurrently; please retry.', 409, 'ORDER_CONFLICT'),
      () => new Error(DEADLOCK_TEXT),
    ]) {
      const state = injectFailures(Infinity, makeError);
      const { error, lines } = await captureLogs(() => claimNextRefundRequest());
      restoreClient();
      assert.equal(state.calls, 1, `${makeError().code || makeError().name} must not be retried`);
      assert.equal(error, state.thrown[0]);
      assert.deepEqual(lines, []);
    }
    assert.equal((await loadRefund(refundForErrors.id)).attempts, 0);
    await clearRefunds();

    // ---------------------------------------------------------------------------
    console.log('4. [GENUINE MYSQL DEADLOCK] Claim transaction is the victim, rolls back and retries...');
    for (const [label, lockRestaurant, expectedCode] of [
      [
        'raw query',
        (tx) => tx.$queryRaw`SELECT id FROM restaurants WHERE id = ${restaurant.id} FOR UPDATE`,
        'P2010',
      ],
      [
        'model query',
        (tx) => tx.restaurant.updateMany({ where: { id: restaurant.id }, data: { city: 'Bengaluru' } }),
        'P2034',
      ],
    ]) {
      const target = await createPaidOrder();
      const refund = await createRefund(target);
      const historyOrder = await createPaidOrder();
      const victimErrors = [];
      let calls = 0;
      let opponent = null;

      // The first attempt runs the worker's real claim, then closes a lock cycle with the
      // opponent before it can commit: worker holds the refund row and wants the restaurant
      // row, opponent holds the restaurant row and wants the refund row.
      prisma.$transaction = async (fn, options) => {
        calls += 1;
        if (calls > 1) {
          await opponent.done; // SKIP LOCKED would otherwise skip the opponent's locked row.
          return realTransaction(fn, options);
        }
        try {
          return await realTransaction(async (tx) => {
            const firstClaim = await fn(tx);
            assert.equal(firstClaim.refundRequest.id, refund.id);
            assert.equal(firstClaim.refundRequest.attempts, 1);
            opponent = startHeavyOpponent(historyOrder.orderId, async (otx, ready) => {
              await otx.$queryRaw`SELECT id FROM restaurants WHERE id = ${restaurant.id} FOR UPDATE`;
              ready();
              await otx.$queryRaw`SELECT id FROM refund_requests WHERE id = ${refund.id} FOR UPDATE`;
            });
            await opponent.ready;
            await lockRestaurant(tx);
            return firstClaim;
          });
        } catch (err) {
          victimErrors.push(err);
          throw err;
        }
      };
      const { result: claimed, error, lines } = await captureLogs(() => claimNextRefundRequest());
      restoreClient();
      await opponent.done;

      assert.equal(victimErrors.length, 1, 'InnoDB must pick the worker as the victim');
      console.log(
        `   ${label}: code=${victimErrors[0].code} meta=${JSON.stringify(victimErrors[0].meta)}`,
      );
      assert.equal(victimErrors[0].code, expectedCode);
      if (expectedCode === 'P2010') {
        assert.equal(String(victimErrors[0].meta.code), '1213');
      }
      assert.equal(error, undefined, `Genuine deadlock must be retried: ${error?.message}`);
      assert.equal(calls, 2);
      assert.equal(lines.length, 1);

      const row = await loadRefund(refund.id);
      assert.equal(claimed.refundRequest.id, refund.id);
      assert.equal(row.status, 'PROCESSING');
      assert.equal(row.attempts, 1, 'The rolled-back claim must leave no trace');
      assert.equal(row.processingExpiresAt.getTime(), claimed.leaseExpiresAt.getTime());
      assert.equal(await claimNextRefundRequest(), null, 'A second worker must not claim the same refund');

      const { result: outcome, calls: gatewayCalls } = await withGatewayCounter(() =>
        executeClaimedRefundRequest(claimed),
      );
      assert.equal(outcome.status, 'SUCCEEDED');
      assert.deepEqual([...gatewayCalls], [[refund.idempotencyKey, 1]]);
      const payment = await prisma.payment.findUnique({ where: { id: target.paymentId } });
      assert.equal(payment.status, 'REFUNDED');
      assert.equal(payment.refundedAmount.toFixed(2), '100.00');
      assert.equal(payment.version, 2, 'The payment must be refunded exactly once');
      const again = await withGatewayCounter(() => processPendingRefundsBatch());
      assert.equal(again.result.processedCount, 0);
      assert.equal(again.calls.size, 0);
      await clearRefunds();
    }

    // ---------------------------------------------------------------------------
    console.log('5. [GENUINE MYSQL CONCURRENCY] Racing workers never claim the same refund...');
    {
      const target = await createPaidOrder();
      for (const status of ['SUCCEEDED', 'SUCCEEDED', 'EXHAUSTED']) {
        await createRefund(target, { status });
      }
      let retries = 0;
      const rounds = 500;
      for (let round = 0; round < rounds; round += 1) {
        const refund = await createRefund(target);
        const { result, error, lines } = await captureLogs(() =>
          Promise.all([claimNextRefundRequest(), claimNextRefundRequest()]),
        );
        assert.equal(error, undefined, error?.message);
        retries += lines.length;
        const winners = result.filter(Boolean);
        assert.equal(winners.length, 1, 'Exactly one worker may claim the refund');
        assert.equal(winners[0].refundRequest.id, refund.id);
        assert.equal((await loadRefund(refund.id)).attempts, 1);
        await prisma.refundRequest.delete({ where: { id: refund.id } });
      }
      console.log(`   ${rounds} two-worker races, ${retries} natural deadlock retries`);
      await clearRefunds();

      const refunds = [];
      for (let i = 0; i < 10; i += 1) {
        refunds.push(await createRefund(target, { amount: '5.00' }));
      }
      const claims = [];
      const drain = async () => {
        for (let claimed = await claimNextRefundRequest(); claimed; claimed = await claimNextRefundRequest()) {
          claims.push(claimed);
        }
      };
      const { error } = await captureLogs(async () => {
        await Promise.all([drain(), drain(), drain(), drain()]);
        await drain(); // SKIP LOCKED may send every racing worker home early.
      });
      assert.equal(error, undefined, error?.message);
      assert.deepEqual(
        claims.map((c) => c.refundRequest.id).sort(),
        refunds.map((r) => r.id).sort(),
        'Every refund must be claimed exactly once',
      );
      const { calls } = await withGatewayCounter(async () => {
        for (const claimed of claims) {
          assert.equal((await executeClaimedRefundRequest(claimed)).status, 'SUCCEEDED');
        }
      });
      assert.equal(calls.size, refunds.length);
      assert.ok([...calls.values()].every((count) => count === 1));
      const payment = await prisma.payment.findUnique({ where: { id: target.paymentId } });
      assert.equal(payment.status, 'PARTIALLY_REFUNDED');
      assert.equal(payment.refundedAmount.toFixed(2), '50.00');
      await clearRefunds();
    }

    // ---------------------------------------------------------------------------
    console.log('6. [LIVE MYSQL + MOCK GATEWAY] Refund success and failure outcomes are unchanged...');
    for (const [label, respond, expectedStatus] of [
      ['success', realRefundPayment, 'SUCCEEDED'],
      [
        'temporary gateway failure',
        async () => {
          throw new Error('Gateway unavailable');
        },
        'FAILED',
      ],
      [
        'permanent gateway failure',
        async () => {
          throw Object.assign(new Error('Refund rejected'), { permanent: true });
        },
        'EXHAUSTED',
      ],
      [
        // The deadlock retry must never wrap a provider call, even for a matching error.
        'gateway error that looks like a deadlock',
        async () => {
          throw rawDeadlock();
        },
        'FAILED',
      ],
    ]) {
      const target = await createPaidOrder();
      const refund = await createRefund(target);
      const { result, calls } = await withGatewayCounter(() => processPendingRefundsBatch(), respond);
      assert.equal(result.processedCount, 1, label);
      assert.equal(result.results[0].status, expectedStatus, label);
      assert.deepEqual([...calls], [[refund.idempotencyKey, 1]], `${label}: one provider call only`);

      const row = await loadRefund(refund.id);
      const payment = await prisma.payment.findUnique({ where: { id: target.paymentId } });
      assert.equal(row.status, expectedStatus, label);
      assert.equal(row.attempts, 1, label);
      assert.equal(row.processingExpiresAt, null, label);
      assert.equal(Boolean(row.nextRetryAt), expectedStatus === 'FAILED', label);
      assert.equal(payment.status, expectedStatus === 'SUCCEEDED' ? 'REFUNDED' : 'CAPTURED', label);
      assert.equal(
        payment.refundedAmount.toFixed(2),
        expectedStatus === 'SUCCEEDED' ? '100.00' : '0.00',
        label,
      );
      await clearRefunds();
    }

    console.log('SUCCESS: All refund deadlock retry tests passed (mocked payment gateway only).');
  } finally {
    restoreClient();
    mockPaymentGateway.refundPayment = realRefundPayment;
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
