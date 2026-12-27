// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedDatabase } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import {
  DEFAULT_AVG_PREP_TIME_MIN,
  ETA_SOURCES,
  ROUTE_SOURCES,
  buildInitialRoutingJobData,
  computeFallbackRoute,
  computeOrderEta,
  computeRemainingPrepSeconds,
  coordsMatch6dp,
  ensureOrderEtaInitialized,
  initializeOrderEtaInTx,
  recalculateOrderEtaInTx,
} from '../src/services/eta.service.js';

async function runUnitTests() {
  console.log('1. [UNIT] Fallback route, (0,0) coords, missing/invalid coords...');
  const zeroRoute = computeFallbackRoute(0, 0, 0, 0);
  assert.equal(zeroRoute.routeSource, ROUTE_SOURCES.HAVERSINE_FALLBACK);
  assert.equal(zeroRoute.isApproximate, true);
  assert.equal(zeroRoute.distanceMeters, 0);
  assert.equal(zeroRoute.durationSeconds, 0);
  assert.equal(zeroRoute.encodedPolyline, null);

  const blrRoute = computeFallbackRoute(12.9716, 77.5946, 12.9352, 77.6245);
  assert.ok(blrRoute.distanceMeters > 0);
  assert.ok(blrRoute.durationSeconds > 0);

  assert.throws(() => computeFallbackRoute(null, 77.5, 12.9, 77.6), (e) => e.code === 'MISSING_COORDINATES');
  assert.throws(() => computeFallbackRoute(95, 77.5, 12.9, 77.6), (e) => e.code === 'INVALID_COORDINATES');

  assert.equal(coordsMatch6dp(12.971601, 77.594601, 12.9716012, 77.5946011), true);
  assert.equal(coordsMatch6dp(12.971601, 77.594601, 12.971649, 77.594601), false);
  assert.equal(coordsMatch6dp(-0, 0, 0, -0.0000001), true);

  console.log('2. [UNIT] Status-dependent prep time & edge cases...');
  const baseNow = new Date('2026-12-25T10:00:00.000Z');
  assert.equal(
    computeRemainingPrepSeconds({ status: 'CONFIRMED', avgPrepTimeMin: 20, now: baseNow }),
    1200,
  );
  assert.equal(
    computeRemainingPrepSeconds({ status: 'CONFIRMED', avgPrepTimeMin: 0, now: baseNow }),
    DEFAULT_AVG_PREP_TIME_MIN * 60,
  );
  assert.equal(
    computeRemainingPrepSeconds({
      status: 'PREPARING',
      avgPrepTimeMin: 20,
      preparingAt: new Date('2026-12-25T09:55:00.000Z'),
      now: baseNow,
    }),
    900,
  );
  // Elapsed > prep -> clamped to 0
  assert.equal(
    computeRemainingPrepSeconds({
      status: 'PREPARING',
      avgPrepTimeMin: 20,
      preparingAt: new Date('2026-12-25T09:20:00.000Z'),
      now: baseNow,
    }),
    0,
  );
  // Missing / invalid / future preparingAt -> safe fallback to full prep time
  const warnings = [];
  assert.equal(
    computeRemainingPrepSeconds({
      status: 'PREPARING',
      avgPrepTimeMin: 15,
      preparingAt: null,
      now: baseNow,
      warn: (m) => warnings.push(m),
    }),
    900,
  );
  assert.equal(
    computeRemainingPrepSeconds({
      status: 'PREPARING',
      avgPrepTimeMin: 15,
      preparingAt: 'not-a-date',
      now: baseNow,
      warn: (m) => warnings.push(m),
    }),
    900,
  );
  assert.equal(
    computeRemainingPrepSeconds({
      status: 'PREPARING',
      avgPrepTimeMin: 15,
      preparingAt: new Date('2026-12-25T10:05:00.000Z'),
      now: baseNow,
    }),
    900,
  );
  assert.equal(warnings.length, 2);
  assert.equal(
    computeRemainingPrepSeconds({ status: 'READY_FOR_PICKUP', avgPrepTimeMin: 20, now: baseNow }),
    0,
  );

  console.log('3. [UNIT] ETA formula components & buildInitialRoutingJobData version check...');
  const confirmedEta = computeOrderEta({
    status: 'CONFIRMED',
    avgPrepTimeMin: 20,
    restaurantToCustomerSeconds: 420,
    dispatchAllowanceSec: 300,
    pickupBufferSec: 120,
    routeSource: ROUTE_SOURCES.GOOGLE_ROUTES,
    isApproximate: false,
    now: baseNow,
  });
  assert.equal(confirmedEta.remainingPrepSeconds, 1200);
  assert.equal(confirmedEta.dispatchAllowanceSeconds, 300);
  assert.equal(confirmedEta.riderToRestaurantSeconds, 0);
  assert.equal(confirmedEta.pickupBufferSeconds, 120);
  assert.equal(confirmedEta.restaurantToCustomerSeconds, 420);
  assert.equal(confirmedEta.totalSeconds, 2040);
  assert.equal(confirmedEta.etaMinutes, 34);
  assert.equal(confirmedEta.etaSource, ETA_SOURCES.GOOGLE_ROUTES);
  assert.equal(confirmedEta.isApproximate, false);
  assert.equal(confirmedEta.estimatedDeliveryAt.toISOString(), '2026-12-25T10:34:00.000Z');

  // Job data uses actual expectedVersion (e.g. 3, not hardcoded 1)
  const jobData = buildInitialRoutingJobData({
    orderId: 'order-abc',
    expectedStatus: 'CONFIRMED',
    expectedVersion: 3,
    originLat: 12.9716,
    originLng: 77.5946,
    destLat: 12.9352,
    destLng: 77.6245,
  });
  assert.equal(jobData.expectedVersion, 3);
  assert.equal(jobData.idempotencyKey, 'route-init:order-abc:v3');
  assert.throws(
    () =>
      buildInitialRoutingJobData({
        orderId: 'order-abc',
        expectedStatus: 'CONFIRMED',
        expectedVersion: 0,
        originLat: 12.9,
        originLng: 77.5,
        destLat: 12.9,
        destLng: 77.6,
      }),
    (e) => e.code === 'INVALID_ORDER_VERSION',
  );

  // Negative-zero normalization inside buildInitialRoutingJobData matches roundCoord6
  const negZeroJob = buildInitialRoutingJobData({
    orderId: 'order-neg0',
    expectedStatus: 'CONFIRMED',
    expectedVersion: 1,
    originLat: -0,
    originLng: -0.0000001,
    destLat: 0,
    destLng: -0,
  });
  assert.equal(negZeroJob.originLat, '0.000000');
  assert.equal(negZeroJob.originLng, '0.000000');
  assert.equal(negZeroJob.destLat, '0.000000');
  assert.equal(negZeroJob.destLng, '0.000000');

  // Non-finite / negative dispatchAllowanceSec & pickupBufferSec rejected
  for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    assert.throws(
      () =>
        computeOrderEta({
          status: 'CONFIRMED',
          avgPrepTimeMin: 20,
          restaurantToCustomerSeconds: 300,
          dispatchAllowanceSec: badVal,
          pickupBufferSec: 120,
          now: baseNow,
        }),
      (e) => e.code === 'INVALID_ETA_INPUT',
    );
    assert.throws(
      () =>
        computeOrderEta({
          status: 'CONFIRMED',
          avgPrepTimeMin: 20,
          restaurantToCustomerSeconds: 300,
          dispatchAllowanceSec: 300,
          pickupBufferSec: badVal,
          now: baseNow,
        }),
      (e) => e.code === 'INVALID_ETA_INPUT',
    );
  }
}

async function runIntegrationTests() {
  console.log('4. [INTEGRATION - MYSQL] Initialization, idempotent recovery, clock monotonicity...');
  const ok = await connectMySQL();
  assert.equal(ok, true, 'MySQL must be connected');
  await claimIsolatedDatabase(getPrismaClient());
  const prisma = getPrismaClient();
  const suffix = crypto.randomBytes(4).toString('hex');

  const user = await prisma.user.create({
    data: {
      email: `eta-test-${suffix}@example.com`,
      phone: `+9199${Math.floor(10000000 + Math.random() * 89999999)}`,
      fullName: 'ETA Test User',
      passwordHash: 'hash',
    },
  });
  const restaurant = await prisma.restaurant.create({
    data: {
      name: `ETA Test Kitchen ${suffix}`,
      slug: `eta-test-kitchen-${suffix}`,
      addressLine: '10 MG Road',
      city: 'Bengaluru',
      latitude: 12.9716,
      longitude: 77.5946,
      avgPrepTimeMin: 20,
      isOpen: true,
      isActive: true,
      verificationStatus: 'APPROVED',
      catalogSyncStatus: 'SYNCED',
    },
  });

  try {
    // 4a. Initialize ETA on CONFIRMED order with version 2 (non-1 version!)
    const order = await prisma.order.create({
      data: {
        orderNumber: `ETA-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '20 Indiranagar',
        deliveryLat: 12.9352,
        deliveryLng: 77.6245,
        status: 'CONFIRMED',
        subtotalAmount: '200.00',
        deliveryFee: '25.00',
        platformFee: '5.00',
        taxAmount: '10.00',
        discountAmount: '0.00',
        totalAmount: '240.00',
        version: 2,
      },
    });

    const t0 = new Date('2026-12-25T10:00:00.000Z');
    const initRes = await prisma.$transaction((tx) =>
      initializeOrderEtaInTx(tx, { order, restaurant, now: t0 }),
    );
    assert.equal(initRes.initialized, true);
    assert.equal(initRes.routingJobCreated, true);
    assert.equal(initRes.idempotencyKey, `route-init:${order.id}:v2`);

    const savedOrder = await prisma.order.findUnique({ where: { id: order.id } });
    assert.ok(savedOrder.initialEstimatedDeliveryAt);
    assert.equal(savedOrder.etaIsApproximate, true);
    assert.equal(savedOrder.routeIsApproximate, true);
    assert.equal(savedOrder.etaSource, ETA_SOURCES.HAVERSINE_FALLBACK);
    assert.equal(savedOrder.routeSource, ROUTE_SOURCES.HAVERSINE_FALLBACK);

    const history1 = await prisma.orderEtaHistory.findMany({ where: { orderId: order.id } });
    assert.equal(history1.length, 1);
    assert.equal(history1[0].isInitial, true);
    assert.equal(history1[0].isApproximate, true);
    assert.equal(history1[0].orderVersion, 2);

    const jobs1 = await prisma.orderRoutingJob.findMany({ where: { orderId: order.id } });
    assert.equal(jobs1.length, 1);
    assert.equal(jobs1[0].expectedVersion, 2);
    assert.equal(jobs1[0].status, 'PENDING');

    // 4b. Idempotent recovery does NOT overwrite already-initialized order
    const dupInit = await ensureOrderEtaInitialized({ orderId: order.id, now: new Date('2026-12-25T10:05:00.000Z') });
    assert.equal(dupInit.initialized, false);
    assert.equal(dupInit.reason, 'ALREADY_INITIALIZED');

    // 4c. Clock behind etaCalculatedAt is rejected (monotonicity guard) & leaves DB untouched
    const historyCountBeforeBehind = await prisma.orderEtaHistory.count({ where: { orderId: order.id } });
    const behindRes = await prisma.$transaction((tx) =>
      recalculateOrderEtaInTx(tx, {
        lockedOrder: savedOrder,
        restaurant,
        now: new Date('2026-12-25T09:59:59.000Z'),
      }),
    );
    assert.equal(behindRes.updated, false);
    assert.equal(behindRes.reason, 'CLOCK_BEHIND');

    const afterBehindOrder = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(afterBehindOrder.estimatedDeliveryAt.toISOString(), savedOrder.estimatedDeliveryAt.toISOString());
    assert.equal(afterBehindOrder.etaCalculatedAt.toISOString(), savedOrder.etaCalculatedAt.toISOString());
    assert.equal(afterBehindOrder.routeDistanceMeters, savedOrder.routeDistanceMeters);
    assert.equal(afterBehindOrder.routeDurationSeconds, savedOrder.routeDurationSeconds);
    assert.equal(afterBehindOrder.routeSource, savedOrder.routeSource);
    assert.equal(afterBehindOrder.routeIsApproximate, savedOrder.routeIsApproximate);
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: order.id } }), historyCountBeforeBehind);

    // 4d. Forward recalculation updates estimatedDeliveryAt without changing initialEstimatedDeliveryAt
    const prepAt = new Date('2026-12-25T10:01:00.000Z');
    const updatedOrderForPrep = await prisma.order.update({
      where: { id: order.id },
      data: { status: 'PREPARING', preparingAt: prepAt, version: 3 },
    });
    const recalcRes = await prisma.$transaction((tx) =>
      recalculateOrderEtaInTx(tx, {
        lockedOrder: updatedOrderForPrep,
        restaurant,
        now: new Date('2026-12-25T10:06:00.000Z'),
      }),
    );
    assert.equal(recalcRes.updated, true);
    assert.equal(recalcRes.eta.remainingPrepSeconds, 900); // 20m - 5m elapsed = 15m

    const afterRecalc = await prisma.order.findUnique({ where: { id: order.id } });
    assert.equal(
      afterRecalc.initialEstimatedDeliveryAt.toISOString(),
      savedOrder.initialEstimatedDeliveryAt.toISOString(),
    );

    const history2 = await prisma.orderEtaHistory.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: 'asc' },
    });
    assert.equal(history2.length, 2);
    assert.equal(history2[1].isInitial, false);
    assert.equal(history2[1].orderVersion, 3);
    assert.equal(history2[1].triggerStatus, 'PREPARING');

    // 4e. ensureOrderEtaInitialized initializes an uninitialized confirmed order safely
    const missingEtaOrder = await prisma.order.create({
      data: {
        orderNumber: `ETA2-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '30 Koramangala',
        deliveryLat: 12.9279,
        deliveryLng: 77.6271,
        status: 'CONFIRMED',
        subtotalAmount: '100.00',
        deliveryFee: '25.00',
        platformFee: '5.00',
        taxAmount: '5.00',
        discountAmount: '0.00',
        totalAmount: '135.00',
        version: 4,
      },
    });
    const recRes = await ensureOrderEtaInitialized({ orderId: missingEtaOrder.id, now: t0 });
    assert.equal(recRes.initialized, true);
    assert.equal(recRes.idempotencyKey, `route-init:${missingEtaOrder.id}:v4`);

    // 4f. Conditional updateMany count === 0 inserts NO history and NO routing job
    const zeroCountOrder = { ...missingEtaOrder, id: missingEtaOrder.id };
    const zeroRes = await prisma.$transaction((tx) =>
      initializeOrderEtaInTx(tx, { order: zeroCountOrder, restaurant, now: new Date('2026-12-25T10:10:00.000Z') }),
    );
    assert.equal(zeroRes.initialized, false);
    assert.equal(zeroRes.reason, 'ALREADY_INITIALIZED');
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: missingEtaOrder.id } }), 1);
    assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: missingEtaOrder.id } }), 1);

    // 4g. Rollback when orderEtaHistory.create fails leaves order ETA null
    const rollbackHistOrder = await prisma.order.create({
      data: {
        orderNumber: `ETAR1-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '31 Koramangala',
        deliveryLat: 12.9279,
        deliveryLng: 77.6271,
        status: 'CONFIRMED',
        subtotalAmount: '100.00',
        deliveryFee: '25.00',
        platformFee: '5.00',
        taxAmount: '5.00',
        discountAmount: '0.00',
        totalAmount: '135.00',
        version: 1,
      },
    });
    await assert.rejects(
      () =>
        prisma.$transaction(async (tx) => {
          const proxyTx = new Proxy(tx, {
            get(target, prop) {
              if (prop === 'orderEtaHistory') {
                return { create: async () => { throw new Error('Simulated history failure'); } };
              }
              return target[prop];
            },
          });
          return initializeOrderEtaInTx(proxyTx, { order: rollbackHistOrder, restaurant, now: t0 });
        }),
      /Simulated history failure/,
    );
    const afterHistRollback = await prisma.order.findUnique({ where: { id: rollbackHistOrder.id } });
    assert.equal(afterHistRollback.initialEstimatedDeliveryAt, null);
    assert.equal(afterHistRollback.estimatedDeliveryAt, null);
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: rollbackHistOrder.id } }), 0);
    assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: rollbackHistOrder.id } }), 0);

    // 4h. Rollback when orderRoutingJob.create fails leaves order ETA & history rolled back
    await assert.rejects(
      () =>
        prisma.$transaction(async (tx) => {
          const proxyTx = new Proxy(tx, {
            get(target, prop) {
              if (prop === 'orderRoutingJob') {
                return {
                  findUnique: async () => null,
                  create: async () => { throw new Error('Simulated routing job failure'); },
                };
              }
              return target[prop];
            },
          });
          return initializeOrderEtaInTx(proxyTx, { order: rollbackHistOrder, restaurant, now: t0 });
        }),
      /Simulated routing job failure/,
    );
    const afterJobRollback = await prisma.order.findUnique({ where: { id: rollbackHistOrder.id } });
    assert.equal(afterJobRollback.initialEstimatedDeliveryAt, null);
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: rollbackHistOrder.id } }), 0);
    assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: rollbackHistOrder.id } }), 0);

    // 4i. Concurrent ensureOrderEtaInitialized calls create exactly 1 history row & 1 routing job
    const concOrder = await prisma.order.create({
      data: {
        orderNumber: `ETAC-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '32 Koramangala',
        deliveryLat: 12.9279,
        deliveryLng: 77.6271,
        status: 'CONFIRMED',
        subtotalAmount: '100.00',
        deliveryFee: '25.00',
        platformFee: '5.00',
        taxAmount: '5.00',
        discountAmount: '0.00',
        totalAmount: '135.00',
        version: 2,
      },
    });
    const concResults = await Promise.all([
      ensureOrderEtaInitialized({ orderId: concOrder.id, now: t0 }),
      ensureOrderEtaInitialized({ orderId: concOrder.id, now: t0 }),
      ensureOrderEtaInitialized({ orderId: concOrder.id, now: t0 }),
    ]);
    assert.equal(concResults.filter((r) => r.initialized).length, 1);
    assert.equal(concResults.filter((r) => r.reason === 'ALREADY_INITIALIZED').length, 2);
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: concOrder.id } }), 1);
    assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: concOrder.id } }), 1);

    // 4j. Skip PENDING_PAYMENT and terminal orders with zero partial writes
    for (const status of ['PENDING_PAYMENT', 'DELIVERED', 'CANCELLED', 'FAILED']) {
      const skipOrder = await prisma.order.create({
        data: {
          orderNumber: `ETAS-${status.slice(0, 3)}-${suffix.toUpperCase()}`,
          customerId: user.id,
          restaurantId: restaurant.id,
          deliveryAddressSnapshot: '33 Koramangala',
          deliveryLat: 12.9279,
          deliveryLng: 77.6271,
          status,
          subtotalAmount: '100.00',
          deliveryFee: '25.00',
          platformFee: '5.00',
          taxAmount: '5.00',
          discountAmount: '0.00',
          totalAmount: '135.00',
          version: 1,
        },
      });
      const skipRes = await ensureOrderEtaInitialized({ orderId: skipOrder.id, now: t0 });
      assert.equal(skipRes.initialized, false);
      assert.equal(skipRes.reason, 'INELIGIBLE_ORDER_STATUS');
      assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: skipOrder.id } }), 0);
      assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: skipOrder.id } }), 0);
    }

    // 4k. Invalid coordinates skipped with zero partial writes
    const badCoordOrder = await prisma.order.create({
      data: {
        orderNumber: `ETAB-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: 'Invalid Coord Test',
        deliveryLat: 95.0,
        deliveryLng: 77.6271,
        status: 'CONFIRMED',
        subtotalAmount: '100.00',
        deliveryFee: '25.00',
        platformFee: '5.00',
        taxAmount: '5.00',
        discountAmount: '0.00',
        totalAmount: '135.00',
        version: 1,
      },
    });
    const badCoordRes = await ensureOrderEtaInitialized({ orderId: badCoordOrder.id, now: t0 });
    assert.equal(badCoordRes.initialized, false);
    assert.equal(badCoordRes.reason, 'INVALID_COORDINATES');
    const badCoordAfter = await prisma.order.findUnique({ where: { id: badCoordOrder.id } });
    assert.equal(badCoordAfter.initialEstimatedDeliveryAt, null);
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: badCoordOrder.id } }), 0);
    assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: badCoordOrder.id } }), 0);

    // 4l. Recalculation with persisted non-approximate GOOGLE_ROUTES route preserves provenance
    const googleOrder = await prisma.order.create({
      data: {
        orderNumber: `ETAG-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '40 MG Road',
        deliveryLat: 12.975,
        deliveryLng: 77.605,
        status: 'READY_FOR_PICKUP',
        subtotalAmount: '100.00',
        deliveryFee: '25.00',
        platformFee: '5.00',
        taxAmount: '5.00',
        discountAmount: '0.00',
        totalAmount: '135.00',
        version: 3,
        initialEstimatedDeliveryAt: t0,
        estimatedDeliveryAt: t0,
        etaCalculatedAt: t0,
        etaSource: ETA_SOURCES.GOOGLE_ROUTES,
        etaIsApproximate: false,
        routeDistanceMeters: 2400,
        routeDurationSeconds: 420,
        routePolyline: 'enc_google_poly',
        routeCalculatedAt: t0,
        routeSource: ROUTE_SOURCES.GOOGLE_ROUTES,
        routeIsApproximate: false,
      },
    });
    const googleRecalc = await prisma.$transaction((tx) =>
      recalculateOrderEtaInTx(tx, {
        lockedOrder: googleOrder,
        restaurant,
        now: new Date('2026-12-25T10:15:00.000Z'),
      }),
    );
    assert.equal(googleRecalc.updated, true);
    assert.equal(googleRecalc.eta.isApproximate, false);
    assert.equal(googleRecalc.eta.etaSource, ETA_SOURCES.GOOGLE_ROUTES);
    assert.equal(googleRecalc.eta.routeSource, ROUTE_SOURCES.GOOGLE_ROUTES);
    assert.equal(googleRecalc.eta.remainingPrepSeconds, 0);

    const googleAfter = await prisma.order.findUnique({ where: { id: googleOrder.id } });
    assert.equal(googleAfter.etaIsApproximate, false);
    assert.equal(googleAfter.etaSource, ETA_SOURCES.GOOGLE_ROUTES);
    assert.equal(googleAfter.routeSource, ROUTE_SOURCES.GOOGLE_ROUTES);
    assert.equal(googleAfter.routeIsApproximate, false);

    console.log('\nPASS: All Stage 4C.1.1 ETA engine unit & MySQL integration tests passed.');
  } finally {
    await prisma.order.deleteMany({ where: { customerId: user.id } });
    await prisma.restaurant.delete({ where: { id: restaurant.id } });
    await prisma.user.delete({ where: { id: user.id } });
    await disconnectMySQL();
  }
}

runUnitTests()
  .then(runIntegrationTests)
  .catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
  });
