// Must stay first: it points the app at the test stores before any app module reads the env.
import {
  assertStoresClaimed,
  claimIsolatedStores,
  releaseIsolatedStores,
} from './isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { env } from '../../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../../src/config/redis.js';
import app from '../../src/app.js';
import { acceptOffer } from '../../src/services/dispatch.service.js';
import { recordRiderLocation } from '../../src/services/riderLocation.service.js';
import { createSession } from '../../src/services/session.service.js';
import { signAccessToken } from '../../src/utils/jwt.js';

env.jwtAccessSecret ||= crypto.randomBytes(32).toString('hex');
env.jwtRefreshSecret ||= crypto.randomBytes(32).toString('hex');
env.paymentWebhookSecret ||= crypto.randomBytes(32).toString('hex');

export const RESTAURANT = { latitude: 12.9716, longitude: 77.5946 };
const METERS_PER_DEGREE_LAT = 111_195;
const DEFAULTS = {
  riderLocationTtlSec: 60,
  dispatchInitialRadiusM: 3000,
  dispatchMaxRadiusM: 10000,
  dispatchRadiusStepM: 2000,
  dispatchOfferTimeoutSec: 30,
  etaMinRecalcIntervalSec: 60,
  trackingHeartbeatSec: 15,
  trackingResyncSec: 30,
  trackingMaxStreams: 5000,
  trackingMaxStreamsPerUser: 10,
};
Object.assign(env, DEFAULTS);

/** A point this many metres north of the restaurant. */
export const metersAway = (meters) => ({
  latitude: RESTAURANT.latitude + meters / METERS_PER_DEGREE_LAT,
  longitude: RESTAURANT.longitude,
});

/** Connects to the isolated stores, runs `defineTests(helpers)` and always cleans up. */
export async function runWithHarness(suiteName, defineTests) {
  try {
    await run(suiteName, defineTests);
  } catch (err) {
    console.error('TEST FAILED:', err);
    process.exitCode = 1;
  } finally {
    await disconnectRedis();
    await disconnectMySQL();
  }
}

async function run(suiteName, defineTests) {
  assert.equal(await connectMySQL(), true, 'MySQL must be connected');
  assert.equal(await connectRedis(), true, 'Redis must be connected');
  const prisma = getPrismaClient();
  const redis = getRedisClient();
  await claimIsolatedStores({ prisma, redis });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let passed = 0;

  async function test(name, fn) {
    await resetDispatchState();
    await fn();
    passed += 1;
    console.log(`  ok ${passed} - ${name}`);
  }

  async function resetDispatchState() {
    Object.assign(env, DEFAULTS);
    await assertStoresClaimed(redis);
    await prisma.deliveryAssignment.deleteMany({});
    await prisma.deliveryOffer.deleteMany({});
    await prisma.payment.deleteMany({});
    await prisma.order.deleteMany({});
    await prisma.riderProfile.deleteMany({});
    const keys = [...(await redis.keys('riders:*')), ...(await redis.keys('rl:api:*'))];
    keys.push(...(await redis.keys('tracking:*')), ...(await redis.keys('routing:*')));
    if (keys.length > 0) await redis.del(keys);
  }

  async function api(method, path, { token, body } = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, code: json.code, data: json.data };
  }

  async function createActor(role) {
    const tag = crypto.randomBytes(6).toString('hex');
    const user = await prisma.user.create({
      data: {
        email: `dispatch_${tag}@example.com`,
        phone: `+1${crypto.randomInt(10 ** 12, 10 ** 13)}`,
        fullName: `Dispatch ${role}`,
        passwordHash: 'not-a-real-hash',
        roles: { create: [{ role }] },
      },
    });
    const { sessionId } = await createSession({
      userId: user.id,
      initialJti: crypto.randomUUID(),
      activeRole: role,
      ttlSeconds: 3600,
    });
    const { token } = signAccessToken({ userId: user.id, roles: [role], activeRole: role, sessionId });
    return { userId: user.id, token };
  }

  /** An eligible, online rider unless told otherwise. `at: null` sends no location. */
  async function createRider({ at = metersAway(500), ...profile } = {}) {
    const actor = await createActor('RIDER');
    const rider = await prisma.riderProfile.create({
      data: {
        userId: actor.userId,
        vehicleType: 'SCOOTER',
        isVerified: true,
        availability: 'AVAILABLE',
        ...profile,
      },
    });
    if (at) await recordRiderLocation({ riderId: rider.id, ...at });
    return { ...actor, id: rider.id };
  }

  const customer = await createActor('CUSTOMER');
  const owner = await createActor('RESTAURANT_OWNER');
  const admin = await createActor('ADMIN');
  const restaurant = await prisma.restaurant.create({
    data: {
      ownerId: owner.userId,
      name: 'Dispatch Test Kitchen',
      slug: `dispatch-${crypto.randomUUID()}`,
      addressLine: '1 MG Road',
      city: 'Bengaluru',
      ...RESTAURANT,
      verificationStatus: 'APPROVED',
      isActive: true,
      isOpen: true,
    },
  });

  async function createOrder(status = 'READY_FOR_PICKUP', overrides = {}) {
    return prisma.order.create({
      data: {
        orderNumber: `T-${crypto.randomBytes(8).toString('hex')}`,
        customerId: customer.userId,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '10 MG Road, Bengaluru',
        deliveryLat: 12.975,
        deliveryLng: 77.605,
        status,
        subtotalAmount: '100.00',
        deliveryFee: '20.00',
        taxAmount: '5.00',
        totalAmount: '125.00',
        payments: { create: { amount: '125.00', method: 'CASH_ON_DELIVERY', provider: 'cod' } },
        ...overrides,
      },
    });
  }

  /** Creates an open offer directly, for races the dispatcher itself would never set up. */
  async function createOffer(orderId, riderId, attemptNumber = 1) {
    return prisma.deliveryOffer.create({
      data: {
        orderId,
        riderProfileId: riderId,
        activeOrderKey: orderId,
        attemptNumber,
        expiresAt: new Date(Date.now() + 30_000),
      },
    });
  }

  /** An order the rider has accepted, through the real accept transaction. */
  async function createAssignedOrder(rider, overrides = {}) {
    const order = await createOrder('SEARCHING_RIDER', overrides);
    const offer = await createOffer(order.id, rider.id);
    await acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId });
    return order;
  }

  const getOrder = (id) =>
    prisma.order.findUnique({
      where: { id },
      include: {
        offers: { orderBy: { attemptNumber: 'asc' } },
        assignments: true,
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });
  const getRider = (id) => prisma.riderProfile.findUnique({ where: { id } });
  const makeOverdue = (offerId) =>
    prisma.deliveryOffer.update({
      where: { id: offerId },
      data: { offeredAt: new Date(Date.now() - 31_000), expiresAt: new Date(Date.now() - 1_000) },
    });

  async function waitFor(check, message, timeoutMs = 5_000) {
    const giveUpAt = Date.now() + timeoutMs;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > giveUpAt) assert.fail(`Timed out waiting: ${message}`);
      await sleep(25);
    }
  }

  /** The stored counter must always match the assignments that are really active. */
  async function assertCapacityConsistent(riderId) {
    const rider = await getRider(riderId);
    const active = await prisma.deliveryAssignment.count({
      where: { riderProfileId: riderId, activeOrderKey: { not: null } },
    });
    assert.equal(rider.activeOrderCount, active);
    assert.ok(active <= rider.maxCapacity);
    return active;
  }

  function assertOneWinner(results, allowedCodes) {
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one must win');
    for (const { reason } of results.filter((r) => r.status === 'rejected')) {
      assert.ok(allowedCodes.includes(reason.code), `unexpected error ${reason.code}: ${reason.message}`);
    }
  }

  try {
    await defineTests({
      prisma,
      redis,
      test,
      api,
      baseUrl,
      createActor,
      resetDispatchState,
      createRider,
      createOrder,
      createOffer,
      createAssignedOrder,
      getOrder,
      getRider,
      makeOverdue,
      waitFor,
      assertCapacityConsistent,
      assertOneWinner,
      customer,
      owner,
      admin,
      restaurant,
    });
    console.log(`SUCCESS: All ${passed} ${suiteName} tests passed.`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await resetDispatchState();
    await prisma.restaurant.deleteMany({});
    await prisma.user.deleteMany({});
    await releaseIsolatedStores(redis);
  }
}
