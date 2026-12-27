// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedDatabase } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { ROUTING_ERROR_CODES, RoutingError } from '../src/routing/routingProvider.interface.js';
import { ETA_SOURCES, ROUTE_SOURCES, initializeOrderEtaInTx } from '../src/services/eta.service.js';
import {
  claimNextRoutingJob,
  computeRoutingJobBackoffMs,
  executeClaimedRoutingJob,
} from '../src/services/routingWorker.service.js';

function fakeGoogleRoute({ durationSeconds = 420, distanceMeters = 2450, fetchedAt = '2026-12-25T10:05:00.000Z', polyline = 'enc_g_1' } = {}) {
  return async () => ({
    provider: 'google_routes',
    routeSource: ROUTE_SOURCES.GOOGLE_ROUTES,
    isApproximate: false,
    isSimulated: false,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_AWARE',
    distanceMeters,
    durationSeconds,
    staticDurationSeconds: Math.max(0, durationSeconds - 60),
    encodedPolyline: polyline,
    fetchedAt,
    cacheHit: false,
  });
}

async function runTests() {
  console.log('1. [UNIT] Exponential backoff with jitter capped at 60s...');
  assert.equal(computeRoutingJobBackoffMs(1, { baseBackoffMs: 2000, jitterRatio: 0, randomFn: () => 0 }), 2000);
  assert.equal(computeRoutingJobBackoffMs(2, { baseBackoffMs: 2000, jitterRatio: 0, randomFn: () => 0 }), 4000);
  assert.equal(computeRoutingJobBackoffMs(3, { baseBackoffMs: 2000, jitterRatio: 0, randomFn: () => 0 }), 8000);
  assert.equal(computeRoutingJobBackoffMs(10, { baseBackoffMs: 2000, jitterRatio: 0.2, randomFn: () => 1 }), 60000);

  console.log('2. [INTEGRATION - MYSQL] Live MySQL routing worker tests...');
  const ok = await connectMySQL();
  assert.equal(ok, true, 'MySQL must be connected');
  await claimIsolatedDatabase(getPrismaClient());
  const prisma = getPrismaClient();
  const suffix = crypto.randomBytes(4).toString('hex');

  const user = await prisma.user.create({
    data: {
      email: `rw-test-${suffix}@example.com`,
      phone: `+9198${Math.floor(10000000 + Math.random() * 89999999)}`,
      fullName: 'Routing Worker Test User',
      passwordHash: 'hash',
    },
  });
  const restaurant = await prisma.restaurant.create({
    data: {
      name: `RW Test Kitchen ${suffix}`,
      slug: `rw-test-kitchen-${suffix}`,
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

  async function seedConfirmedOrderWithJob({ tag, status = 'CONFIRMED', version = 1, preparingAt = null, deliveryLat = 12.9352, deliveryLng = 77.6245, now = new Date('2026-12-25T10:00:00.000Z') }) {
    const order = await prisma.order.create({
      data: {
        orderNumber: `RW-${tag}-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '20 Indiranagar',
        deliveryLat,
        deliveryLng,
        status,
        preparingAt,
        subtotalAmount: '200.00',
        deliveryFee: '25.00',
        platformFee: '5.00',
        taxAmount: '10.00',
        discountAmount: '0.00',
        totalAmount: '240.00',
        version,
      },
    });
    const init = await prisma.$transaction((tx) => initializeOrderEtaInTx(tx, { order, restaurant, now }));
    assert.equal(init.initialized, true);
    const job = await prisma.orderRoutingJob.findFirst({ where: { orderId: order.id } });
    return { order: await prisma.order.findUnique({ where: { id: order.id } }), job };
  }

  try {
    // 2a. Two concurrent claimers cannot claim the same job
    const c1 = await seedConfirmedOrderWithJob({ tag: 'CONC' });
    const [claimA, claimB] = await Promise.all([
      claimNextRoutingJob({ leaseMs: 30000 }),
      claimNextRoutingJob({ leaseMs: 30000 }),
    ]);
    const won = [claimA, claimB].filter((c) => c && c.job.id === c1.job.id);
    assert.equal(won.length, 1, 'Exactly one concurrent claimer may claim a job');
    // Clean up c1 so it doesn't interfere with later FIFO claims
    await prisma.orderRoutingJob.update({ where: { id: c1.job.id }, data: { status: 'CANCELLED', processingExpiresAt: null } });

    // 2b. Expired lease recovery + stale worker cannot persist success OR failure
    const staleClaim = await seedConfirmedOrderWithJob({ tag: 'STALE' });
    const worker1 = await claimNextRoutingJob({ leaseMs: 5000, nowFn: () => new Date('2026-12-25T10:00:00.000Z') });
    assert.equal(worker1.job.id, staleClaim.job.id);
    // Simulate lease expiry and reclaim by worker2
    const worker2 = await claimNextRoutingJob({ leaseMs: 30000, nowFn: () => new Date('2026-12-25T10:00:10.000Z') });
    assert.equal(worker2.job.id, staleClaim.job.id);
    assert.equal(worker2.job.attempts, 2);

    const staleSuccess = await executeClaimedRoutingJob(worker1, {
      routeFn: fakeGoogleRoute(),
      nowFn: () => new Date('2026-12-25T10:00:12.000Z'),
    });
    assert.equal(staleSuccess.status, 'LEASE_LOST');

    const staleFailure = await executeClaimedRoutingJob(worker1, {
      routeFn: async () => {
        throw new RoutingError('boom', { isTransient: true, code: ROUTING_ERROR_CODES.PROVIDER_TIMEOUT });
      },
      nowFn: () => new Date('2026-12-25T10:00:12.000Z'),
    });
    assert.equal(staleFailure.status, 'LEASE_LOST');

    // worker2 succeeds cleanly
    const w2Res = await executeClaimedRoutingJob(worker2, {
      routeFn: fakeGoogleRoute({ durationSeconds: 420, distanceMeters: 2450, fetchedAt: '2026-12-25T10:00:15.000Z' }),
      nowFn: () => new Date('2026-12-25T10:00:16.000Z'),
    });
    assert.equal(w2Res.status, 'SUCCEEDED');
    const upgradedOrder = await prisma.order.findUnique({ where: { id: staleClaim.order.id } });
    assert.equal(upgradedOrder.initialEstimatedDeliveryAt.toISOString(), staleClaim.order.initialEstimatedDeliveryAt.toISOString());
    assert.equal(upgradedOrder.routeSource, ROUTE_SOURCES.GOOGLE_ROUTES);
    assert.equal(upgradedOrder.etaSource, ETA_SOURCES.GOOGLE_ROUTES);
    assert.equal(upgradedOrder.etaIsApproximate, false);
    assert.equal(upgradedOrder.routeIsApproximate, false);
    assert.equal(upgradedOrder.routePolyline, 'enc_g_1');

    // 2c. Final-attempt expired lease swept to EXHAUSTED (respects CHECK attempts <= maxAttempts)
    const fin = await seedConfirmedOrderWithJob({ tag: 'FIN' });
    await prisma.orderRoutingJob.update({
      where: { id: fin.job.id },
      data: {
        status: 'PROCESSING',
        attempts: fin.job.maxAttempts,
        processingExpiresAt: new Date('2026-12-25T09:50:00.000Z'),
      },
    });
    const afterSweepClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:00:00.000Z') });
    assert.equal(afterSweepClaim, null);
    const finJob = await prisma.orderRoutingJob.findUnique({ where: { id: fin.job.id } });
    assert.equal(finJob.status, 'EXHAUSTED');
    assert.equal(finJob.attempts, fin.job.maxAttempts);

    // 2d. Terminal order route discard
    const term = await seedConfirmedOrderWithJob({ tag: 'TERM' });
    const termClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:01:00.000Z') });
    assert.equal(termClaim.job.id, term.job.id);
    await prisma.order.update({ where: { id: term.order.id }, data: { status: 'CANCELLED', version: 2 } });
    const termRes = await executeClaimedRoutingJob(termClaim, {
      routeFn: fakeGoogleRoute(),
      nowFn: () => new Date('2026-12-25T10:01:05.000Z'),
    });
    assert.equal(termRes.status, 'CANCELLED');
    assert.equal(termRes.reason, 'ORDER_TERMINAL_OR_INELIGIBLE');
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: term.order.id } }), 1);

    // 2e. Coordinate mismatch route discard
    const coord = await seedConfirmedOrderWithJob({ tag: 'COORD' });
    const coordClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:01:00.000Z') });
    await prisma.order.update({ where: { id: coord.order.id }, data: { deliveryLat: 12.95, deliveryLng: 77.65, version: 2 } });
    const coordRes = await executeClaimedRoutingJob(coordClaim, {
      routeFn: fakeGoogleRoute(),
      nowFn: () => new Date('2026-12-25T10:01:05.000Z'),
    });
    assert.equal(coordRes.status, 'CANCELLED');
    assert.equal(coordRes.reason, 'COORDINATES_CHANGED');
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: coord.order.id } }), 1);

    // 2f. Order-version advancement during provider call reuses route for CURRENT locked state
    const adv = await seedConfirmedOrderWithJob({ tag: 'ADV' });
    const advClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:01:00.000Z') });
    const prepAt = new Date('2026-12-25T10:02:00.000Z');
    await prisma.order.update({
      where: { id: adv.order.id },
      data: { status: 'PREPARING', preparingAt: prepAt, version: 2 },
    });
    const advRes = await executeClaimedRoutingJob(advClaim, {
      routeFn: fakeGoogleRoute({ durationSeconds: 360, distanceMeters: 2100, fetchedAt: '2026-12-25T10:06:00.000Z' }),
      nowFn: () => new Date('2026-12-25T10:07:00.000Z'),
    });
    assert.equal(advRes.status, 'SUCCEEDED');
    assert.equal(advRes.triggerStatus, 'PREPARING');
    assert.equal(advRes.orderVersion, 2);
    const advHist = await prisma.orderEtaHistory.findMany({ where: { orderId: adv.order.id }, orderBy: { createdAt: 'asc' } });
    assert.equal(advHist.length, 2);
    assert.equal(advHist[1].triggerStatus, 'PREPARING');
    assert.equal(advHist[1].orderVersion, 2);
    assert.equal(advHist[1].remainingPrepSeconds, 900); // 20m - 5m elapsed
    assert.equal(advHist[1].isApproximate, false);

    // 2g. Newer provider route already persisted wins over older provider result
    const newer = await seedConfirmedOrderWithJob({ tag: 'NEW' });
    await prisma.order.update({
      where: { id: newer.order.id },
      data: {
        routeIsApproximate: false,
        routeSource: ROUTE_SOURCES.GOOGLE_ROUTES,
        routeCalculatedAt: new Date('2026-12-25T10:10:00.000Z'),
        routeDurationSeconds: 300,
      },
    });
    const newerClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:10:05.000Z') });
    const newerRes = await executeClaimedRoutingJob(newerClaim, {
      routeFn: fakeGoogleRoute({ durationSeconds: 999, fetchedAt: '2026-12-25T10:09:00.000Z' }),
      nowFn: () => new Date('2026-12-25T10:10:06.000Z'),
    });
    assert.equal(newerRes.status, 'CANCELLED');
    assert.equal(newerRes.reason, 'SUPERSEDED_BY_NEWER_ROUTE');
    const newerAfter = await prisma.order.findUnique({ where: { id: newer.order.id } });
    assert.equal(newerAfter.routeDurationSeconds, 300);

    // 2h. Transient failure -> FAILED with backoff; Permanent failure -> EXHAUSTED immediately; fallback ETA preserved
    const tr = await seedConfirmedOrderWithJob({ tag: 'TR' });
    const trClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:01:00.000Z') });
    const trRes = await executeClaimedRoutingJob(trClaim, {
      routeFn: async () => {
        throw new RoutingError('rate limited', { isTransient: true, code: ROUTING_ERROR_CODES.PROVIDER_RATE_LIMITED });
      },
      baseBackoffMs: 2000,
      jitterRatio: 0,
      nowFn: () => new Date('2026-12-25T10:01:01.000Z'),
    });
    assert.equal(trRes.status, 'FAILED');
    assert.ok(trRes.nextRetryAt);
    const trAfter = await prisma.order.findUnique({ where: { id: tr.order.id } });
    assert.equal(trAfter.routeSource, ROUTE_SOURCES.HAVERSINE_FALLBACK);
    await prisma.orderRoutingJob.update({ where: { id: tr.job.id }, data: { status: 'CANCELLED' } });

    const pm = await seedConfirmedOrderWithJob({ tag: 'PM' });
    const pmClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:01:00.000Z') });
    const pmRes = await executeClaimedRoutingJob(pmClaim, {
      routeFn: async () => {
        throw new RoutingError('bad auth', { isTransient: false, code: ROUTING_ERROR_CODES.AUTH_ERROR });
      },
      nowFn: () => new Date('2026-12-25T10:01:01.000Z'),
    });
    assert.equal(pmRes.status, 'EXHAUSTED');

    // 2i. CLOCK_BEHIND is retryable (FAILED with nextRetryAt), leaves order ETA/route intact
    const clk = await seedConfirmedOrderWithJob({ tag: 'CLK', now: new Date('2026-12-25T10:05:00.000Z') });
    const clkClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:05:01.000Z') });
    const clkRes = await executeClaimedRoutingJob(clkClaim, {
      routeFn: fakeGoogleRoute({ fetchedAt: '2026-12-25T10:05:02.000Z' }),
      nowFn: () => new Date('2026-12-25T10:04:00.000Z'), // behind 10:05:00
    });
    assert.equal(clkRes.status, 'FAILED');
    assert.equal(clkRes.reason, 'CLOCK_BEHIND');
    assert.ok(clkRes.nextRetryAt);
    const clkAfter = await prisma.order.findUnique({ where: { id: clk.order.id } });
    assert.equal(clkAfter.routeSource, ROUTE_SOURCES.HAVERSINE_FALLBACK);
    assert.equal(clkAfter.etaCalculatedAt.toISOString(), clk.order.etaCalculatedAt.toISOString());
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: clk.order.id } }), 1);

    // 2j. DB rollback on persistence failure leaves job PROCESSING & order untouched
    const rb = await seedConfirmedOrderWithJob({ tag: 'RB' });
    await prisma.orderRoutingJob.update({ where: { id: clk.job.id }, data: { status: 'CANCELLED' } });
    const rbClaim = await claimNextRoutingJob({ nowFn: () => new Date('2026-12-25T10:06:00.000Z') });
    assert.equal(rbClaim.job.id, rb.job.id);
    const proxyPrisma = new Proxy(prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (fn) =>
            target.$transaction(async (tx) => {
              const proxyTx = new Proxy(tx, {
                get(t, p) {
                  if (p === 'orderEtaHistory') {
                    return { create: async () => { throw new Error('Simulated persistence failure'); } };
                  }
                  return t[p];
                },
              });
              return fn(proxyTx);
            });
        }
        return target[prop];
      },
    });
    await assert.rejects(
      () =>
        executeClaimedRoutingJob(rbClaim, {
          routeFn: fakeGoogleRoute(),
          nowFn: () => new Date('2026-12-25T10:06:05.000Z'),
          prismaClient: proxyPrisma,
        }),
      /Simulated persistence failure/,
    );
    const rbOrderAfter = await prisma.order.findUnique({ where: { id: rb.order.id } });
    assert.equal(rbOrderAfter.routeSource, ROUTE_SOURCES.HAVERSINE_FALLBACK);
    const rbJobAfter = await prisma.orderRoutingJob.findUnique({ where: { id: rb.job.id } });
    assert.equal(rbJobAfter.status, 'PROCESSING');

    console.log('\nPASS: All Stage 4C.2A durable routing worker tests passed.');
  } finally {
    await prisma.order.deleteMany({ where: { customerId: user.id } });
    await prisma.restaurant.delete({ where: { id: restaurant.id } });
    await prisma.user.delete({ where: { id: user.id } });
    await disconnectMySQL();
  }
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
