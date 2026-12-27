// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedDatabase } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import './../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import {
  acquireIdempotencyKey,
  completeIdempotencyRecord,
  failIdempotencyRecord,
  hashRequestPayload,
} from '../src/services/idempotency.service.js';
import {
  MAX_DECIMAL_10_2_PAISE,
  assertPaise,
  decimalToPaise,
  paiseToDecimalString,
  percentOfPaise,
} from '../src/utils/money.js';
import {
  ORDER_STATUS,
  assertOrderTransition,
  canTransitionOrderStatus,
  evaluateCancellationPolicy,
} from '../src/utils/orderStateMachine.js';
import {
  PAYMENT_STATUS,
  assertPaymentTransition,
  canTransitionPaymentStatus,
  computeNextRefundState,
} from '../src/utils/paymentStateMachine.js';

function runMoneyTests() {
  console.log('1. [UNIT] Testing integer-paise money conversions & bounds...');

  assert.equal(paiseToDecimalString(0), '0.00');
  assert.equal(paiseToDecimalString(5), '0.05');
  assert.equal(paiseToDecimalString(19905), '199.05');
  assert.equal(paiseToDecimalString(MAX_DECIMAL_10_2_PAISE), '99999999.99');

  assert.equal(decimalToPaise('0.00'), 0);
  assert.equal(decimalToPaise('0.05'), 5);
  assert.equal(decimalToPaise('199.5'), 19950);
  assert.equal(decimalToPaise('199'), 19900);
  assert.equal(decimalToPaise('99999999.99'), MAX_DECIMAL_10_2_PAISE);

  assert.throws(() => assertPaise(-1), (e) => e.code === 'INVALID_MONEY');
  assert.throws(() => assertPaise(12.5), (e) => e.code === 'INVALID_MONEY');
  assert.throws(() => assertPaise(MAX_DECIMAL_10_2_PAISE + 1), (e) => e.code === 'MONEY_OVERFLOW');
  assert.throws(() => decimalToPaise('10.123'), (e) => e.code === 'INVALID_MONEY');
  assert.throws(() => decimalToPaise('-5.00'), (e) => e.code === 'INVALID_MONEY');

  // BigInt precision check
  assert.equal(percentOfPaise(25000, 15), 3750);
  assert.equal(percentOfPaise(9_999_999_999, 99), 9_899_999_999);
}

function runStateMachineTests() {
  console.log('2. [UNIT] Testing Order & Payment state machines and cancellation policy...');

  // Order transitions
  assert.equal(canTransitionOrderStatus(ORDER_STATUS.PENDING_PAYMENT, ORDER_STATUS.CONFIRMED), true);
  assert.equal(canTransitionOrderStatus(ORDER_STATUS.CONFIRMED, ORDER_STATUS.PREPARING), true);
  assert.equal(canTransitionOrderStatus(ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED), false);
  assert.equal(canTransitionOrderStatus(ORDER_STATUS.CANCELLED, ORDER_STATUS.CONFIRMED), false);
  assert.throws(
    () => assertOrderTransition(ORDER_STATUS.PENDING_PAYMENT, ORDER_STATUS.DELIVERED),
    (e) => e.code === 'INVALID_ORDER_TRANSITION',
  );

  // COD cancellation -> never creates gateway RefundRequest
  const codCancel = evaluateCancellationPolicy({
    orderStatus: ORDER_STATUS.CONFIRMED,
    totalAmountPaise: 30000,
    actorType: 'CUSTOMER',
    paymentMethod: 'CASH_ON_DELIVERY',
    paymentStatus: PAYMENT_STATUS.PENDING,
  });
  assert.equal(codCancel.cancellationFeePaise, 0);
  assert.equal(codCancel.refundPaise, 0);
  assert.equal(codCancel.refundType, null);

  // AUTHORIZED (uncaptured) payment -> VOID_RELEASE
  const authCancel = evaluateCancellationPolicy({
    orderStatus: ORDER_STATUS.CONFIRMED,
    totalAmountPaise: 30000,
    actorType: 'CUSTOMER',
    paymentMethod: 'CARD',
    paymentStatus: PAYMENT_STATUS.AUTHORIZED,
    capturedPaise: 30000,
  });
  assert.equal(authCancel.refundType, 'VOID_RELEASE');
  assert.equal(authCancel.refundPaise, 30000);

  // CAPTURED post-prep customer cancel -> applies fee & refunds remainder
  const postPrepCancel = evaluateCancellationPolicy({
    orderStatus: ORDER_STATUS.PREPARING,
    totalAmountPaise: 30000,
    actorType: 'CUSTOMER',
    configuredPostPrepFeePaise: 5000,
    paymentMethod: 'UPI',
    paymentStatus: PAYMENT_STATUS.CAPTURED,
    capturedPaise: 30000,
  });
  assert.equal(postPrepCancel.cancellationFeePaise, 5000);
  assert.equal(postPrepCancel.refundType, 'REFUND');
  assert.equal(postPrepCancel.refundPaise, 25000);

  // Restaurant rejection/failure -> NEVER charges customer a fee
  const restFail = evaluateCancellationPolicy({
    orderStatus: ORDER_STATUS.PREPARING,
    totalAmountPaise: 30000,
    actorType: 'RESTAURANT',
    targetStatus: ORDER_STATUS.FAILED,
    configuredPostPrepFeePaise: 5000,
    paymentMethod: 'UPI',
    paymentStatus: PAYMENT_STATUS.CAPTURED,
    capturedPaise: 30000,
  });
  assert.equal(restFail.cancellationFeePaise, 0);
  assert.equal(restFail.refundPaise, 30000);

  // Payment transitions & over-refund protection
  assert.equal(canTransitionPaymentStatus(PAYMENT_STATUS.PENDING, PAYMENT_STATUS.CAPTURED), true);
  assert.equal(canTransitionPaymentStatus(PAYMENT_STATUS.REFUNDED, PAYMENT_STATUS.CAPTURED), false);
  assert.throws(
    () => assertPaymentTransition(PAYMENT_STATUS.FAILED, PAYMENT_STATUS.CAPTURED),
    (e) => e.code === 'INVALID_PAYMENT_TRANSITION',
  );

  const partial = computeNextRefundState({
    currentStatus: PAYMENT_STATUS.CAPTURED,
    paymentAmountPaise: 30000,
    alreadyRefundedPaise: 0,
    refundDeltaPaise: 10000,
  });
  assert.equal(partial.nextStatus, PAYMENT_STATUS.PARTIALLY_REFUNDED);
  assert.equal(partial.nextRefundedPaise, 10000);

  assert.throws(
    () =>
      computeNextRefundState({
        currentStatus: PAYMENT_STATUS.PARTIALLY_REFUNDED,
        paymentAmountPaise: 30000,
        alreadyRefundedPaise: 10000,
        refundDeltaPaise: 25000,
      }),
    (e) => e.code === 'OVER_REFUND_REJECTED',
  );
  assert.throws(
    () =>
      computeNextRefundState({
        currentStatus: PAYMENT_STATUS.CAPTURED,
        paymentAmountPaise: 30000,
        alreadyRefundedPaise: 0,
        refundDeltaPaise: 0,
      }),
    (e) => e.code === 'INVALID_REFUND_AMOUNT',
  );
}

async function runMySqlIntegrationAndConcurrencyTests() {
  console.log('3. [INTEGRATION - MYSQL] Testing atomic idempotency takeover, refund locks & CHECK constraints...');
  const mysqlOk = await connectMySQL();
  assert.equal(mysqlOk, true, 'MySQL must be connected');
  await claimIsolatedDatabase(getPrismaClient());

  const prisma = getPrismaClient();
  const suffix = crypto.randomBytes(4).toString('hex');
  const createdIdempotencyIds = [];
  let testUserId = null;
  let testRestaurantId = null;
  let testOrderId = null;

  try {
    // 3a. Idempotency create -> complete -> replay -> mismatch
    const key1 = `order-key-${suffix}`;
    const hash1 = hashRequestPayload({ total: 25000 });
    const acq1 = await acquireIdempotencyKey({
      scope: 'ORDER_CREATE',
      actorKey: `user-${suffix}`,
      idempotencyKey: key1,
      requestHash: hash1,
    });
    assert.equal(acq1.action, 'PROCEED');
    createdIdempotencyIds.push(acq1.recordId);

    // Concurrent duplicate while PROCESSING -> 409 REQUEST_IN_PROGRESS
    await assert.rejects(
      () =>
        acquireIdempotencyKey({
          scope: 'ORDER_CREATE',
          actorKey: `user-${suffix}`,
          idempotencyKey: key1,
          requestHash: hash1,
        }),
      (e) => e.code === 'REQUEST_IN_PROGRESS',
    );

    await prisma.$transaction(async (tx) => {
      await completeIdempotencyRecord(tx, acq1.recordId, {
        resourceId: `ord-${suffix}`,
        responseStatus: 201,
        responseBody: { orderId: `ord-${suffix}` },
      });
    });

    // failIdempotencyRecord must NEVER overwrite a COMPLETED record
    await failIdempotencyRecord(acq1.recordId);

    const replay = await acquireIdempotencyKey({
      scope: 'ORDER_CREATE',
      actorKey: `user-${suffix}`,
      idempotencyKey: key1,
      requestHash: hash1,
    });
    assert.equal(replay.action, 'REPLAY');
    assert.equal(replay.responseStatus, 201);
    assert.equal(replay.resourceId, `ord-${suffix}`);

    await assert.rejects(
      () =>
        acquireIdempotencyKey({
          scope: 'ORDER_CREATE',
          actorKey: `user-${suffix}`,
          idempotencyKey: key1,
          requestHash: hashRequestPayload({ total: 99999 }),
        }),
      (e) => e.code === 'IDEMPOTENCY_KEY_MISMATCH',
    );

    // 3b. Concurrent takeover race on an expired PROCESSING record -> exactly 1 winner!
    const expiredKey = `expired-key-${suffix}`;
    const expiredHash = hashRequestPayload({ item: 'pizza' });
    const expiredRec = await prisma.idempotencyRecord.create({
      data: {
        scope: 'ORDER_CREATE',
        actorKey: `user-${suffix}`,
        idempotencyKey: expiredKey,
        requestHash: expiredHash,
        status: 'PROCESSING',
        processingExpiresAt: new Date(Date.now() - 5000),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    createdIdempotencyIds.push(expiredRec.id);

    const raceResults = await Promise.allSettled([
      acquireIdempotencyKey({
        scope: 'ORDER_CREATE',
        actorKey: `user-${suffix}`,
        idempotencyKey: expiredKey,
        requestHash: expiredHash,
      }),
      acquireIdempotencyKey({
        scope: 'ORDER_CREATE',
        actorKey: `user-${suffix}`,
        idempotencyKey: expiredKey,
        requestHash: expiredHash,
      }),
    ]);

    const winners = raceResults.filter((r) => r.status === 'fulfilled');
    const losers = raceResults.filter((r) => r.status === 'rejected');
    assert.equal(winners.length, 1, 'Exactly one concurrent caller may take over expired PROCESSING');
    assert.equal(losers.length, 1);
    assert.equal(losers[0].reason.code, 'REQUEST_IN_PROGRESS');

    // 3c. RefundRequest & Payment row-level lock over-refund protection + CHECK constraints
    const user = await prisma.user.create({
      data: {
        email: `m4s1_${suffix}@example.com`,
        phone: `+190${Math.floor(10000000 + Math.random() * 89999999)}`,
        fullName: 'M4 Stage1 User',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
      },
    });
    testUserId = user.id;

    const restaurant = await prisma.restaurant.create({
      data: {
        ownerId: user.id,
        name: `M4 Stage1 Rest ${suffix}`,
        slug: `m4-s1-rest-${suffix}`,
        addressLine: '1 Test Road',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
      },
    });
    testRestaurantId = restaurant.id;

    const order = await prisma.order.create({
      data: {
        orderNumber: `TM-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '1 Test Road, Bengaluru',
        deliveryLat: 12.9716,
        deliveryLng: 77.5946,
        status: 'CONFIRMED',
        subtotalAmount: '200.00',
        deliveryFee: '30.00',
        platformFee: '5.00',
        taxAmount: '15.00',
        discountAmount: '0.00',
        totalAmount: '250.00',
      },
    });
    testOrderId = order.id;

    const payment = await prisma.payment.create({
      data: {
        orderId: order.id,
        amount: '250.00',
        refundedAmount: '0.00',
        method: 'UPI',
        status: 'CAPTURED',
        provider: 'mock_gateway',
        providerPaymentId: `pay_${suffix}`,
      },
    });

    // Reject zero-amount RefundRequest via MySQL CHECK constraint (chk_refund_request_values)
    await assert.rejects(
      () =>
        prisma.refundRequest.create({
          data: {
            orderId: order.id,
            paymentId: payment.id,
            idempotencyKey: `zero-${suffix}`,
            amount: '0.00',
            reason: 'Zero invalid',
          },
        }),
    );

    // Concurrent over-refund simulation using SELECT ... FOR UPDATE on Payment
    const applyRefundAtomically = async (deltaPaise) =>
      prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw`
          SELECT id, status, amount, refundedAmount
          FROM payments
          WHERE id = ${payment.id}
          FOR UPDATE
        `;
        const locked = rows[0];
        const next = computeNextRefundState({
          currentStatus: locked.status,
          paymentAmountPaise: decimalToPaise(locked.amount),
          alreadyRefundedPaise: decimalToPaise(locked.refundedAmount),
          refundDeltaPaise: deltaPaise,
        });
        return tx.payment.update({
          where: { id: payment.id },
          data: {
            status: next.nextStatus,
            refundedAmount: paiseToDecimalString(next.nextRefundedPaise),
            version: { increment: 1 },
          },
        });
      });

    // Race two 150.00 refunds against a 250.00 payment -> exactly 1 succeeds, 1 rejects with OVER_REFUND_REJECTED
    const refundRace = await Promise.allSettled([
      applyRefundAtomically(15000),
      applyRefundAtomically(15000),
    ]);
    assert.equal(refundRace.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(refundRace.filter((r) => r.status === 'rejected').length, 1);
    assert.equal(
      refundRace.find((r) => r.status === 'rejected').reason.code,
      'OVER_REFUND_REJECTED',
    );

    const finalPayment = await prisma.payment.findUnique({ where: { id: payment.id } });
    assert.equal(decimalToPaise(finalPayment.refundedAmount), 15000);
    assert.equal(finalPayment.status, 'PARTIALLY_REFUNDED');

    console.log('SUCCESS: All Milestone 4 Stage 1 unit, MySQL CHECK, and concurrency tests passed.');
  } finally {
    if (testOrderId) {
      await prisma.payment.deleteMany({ where: { orderId: testOrderId } }).catch(() => {});
      await prisma.order.delete({ where: { id: testOrderId } }).catch(() => {});
    }
    if (testRestaurantId) {
      await prisma.restaurant.delete({ where: { id: testRestaurantId } }).catch(() => {});
    }
    if (testUserId) {
      await prisma.user.delete({ where: { id: testUserId } }).catch(() => {});
    }
    if (createdIdempotencyIds.length > 0) {
      await prisma.idempotencyRecord
        .deleteMany({ where: { id: { in: createdIdempotencyIds } } })
        .catch(() => {});
    }
    await disconnectMySQL();
  }
}

async function main() {
  runMoneyTests();
  runStateMachineTests();
  await runMySqlIntegrationAndConcurrencyTests();
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
