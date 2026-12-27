// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedStores, releaseIsolatedStores } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import mongoose from 'mongoose';
import { env } from '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';
import app from '../src/app.js';
import { mockPaymentGateway } from '../src/gateways/mockPayment.gateway.js';
import { MenuCategory, MenuItem, RestaurantCatalog } from '../src/models/index.js';
import { ROUTING_ERROR_CODES, RoutingError } from '../src/routing/routingProvider.interface.js';
import { ETA_SOURCES, ROUTE_SOURCES } from '../src/services/eta.service.js';
import {
  claimNextRoutingJob,
  executeClaimedRoutingJob,
} from '../src/services/routingWorker.service.js';
import { createSession, revokeUserSession } from '../src/services/session.service.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { repairMissingOrderEtas } from './repair-missing-order-etas.js';

if (!env.jwtAccessSecret) {
  env.jwtAccessSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.jwtRefreshSecret) {
  env.jwtRefreshSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.paymentWebhookSecret) {
  env.paymentWebhookSecret = 'test-stage4c3-webhook-secret';
}

const silentLogger = { log() {}, warn() {}, error() {} };

async function jsonRequest(baseUrl, path, { method = 'POST', body, token, headers = {} } = {}) {
  const rawBody = body !== undefined ? JSON.stringify(body) : undefined;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: rawBody,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function googleRoute({ durationSeconds = 420, distanceMeters = 2450 } = {}) {
  return {
    provider: 'google_routes',
    routeSource: ROUTE_SOURCES.GOOGLE_ROUTES,
    isApproximate: false,
    isSimulated: false,
    distanceMeters,
    durationSeconds,
    encodedPolyline: 'enc_4c3',
    fetchedAt: new Date().toISOString(),
    cacheHit: false,
  };
}

async function runTests() {
  console.log(
    '1. [LIVE MYSQL/REDIS + MOCKED MONGOOSE, PAYMENT GATEWAY AND ROUTING PROVIDER] Running Orders Stage 4C.3 tests...',
  );
  mockPaymentGateway.reset();

  assert.equal(await connectMySQL(), true, 'MySQL must be connected');
  assert.equal(await connectRedis(), true, 'Redis must be connected');
  await claimIsolatedStores({ prisma: getPrismaClient(), redis: getRedisClient() });

  const prisma = getPrismaClient();
  const suffix = crypto.randomBytes(4).toString('hex');

  const createdUserIds = [];
  const createdRestaurantIds = [];
  const createdSessions = [];
  const createdIdemKeys = [];

  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origCatFindOne = RestaurantCatalog.findOne;
  const origMenuCatFind = MenuCategory.find;
  const origMenuItemFind = MenuItem.find;

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function createActor(tag, role) {
    const user = await prisma.user.create({
      data: {
        email: `o4c3_${tag}_${suffix}@example.com`,
        phone: `+17${Math.floor(1000000000 + Math.random() * 8999999999)}`,
        fullName: `Stage4C3 ${tag}`,
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
        roles: { create: [{ role }] },
      },
    });
    createdUserIds.push(user.id);
    const { sessionId } = await createSession({
      userId: user.id,
      initialJti: crypto.randomUUID(),
      activeRole: role,
      ttlSeconds: 3600,
      deviceInfo: 'test-orders-stage4c3',
      ip: '127.0.0.1',
    });
    createdSessions.push({ familyId: sessionId, userId: user.id });
    const { token } = signAccessToken({ userId: user.id, roles: [role], activeRole: role, sessionId });
    return { id: user.id, token };
  }

  /** Runs fn while every transaction's tx[model][method] throws, to prove rollback. */
  async function withFailingTxWrite(model, method, fn) {
    const original = prisma.$transaction;
    let hits = 0;
    prisma.$transaction = (work, ...rest) => {
      if (typeof work !== 'function') return original.call(prisma, work, ...rest);
      return original.call(
        prisma,
        (tx) =>
          work(
            new Proxy(tx, {
              get(target, prop) {
                if (prop !== model) {
                  const value = target[prop];
                  return typeof value === 'function' ? value.bind(target) : value;
                }
                return new Proxy(target[model], {
                  get(delegate, key) {
                    if (key !== method) return Reflect.get(delegate, key);
                    return async () => {
                      hits += 1;
                      throw new Error(`Simulated ${model}.${method} failure`);
                    };
                  },
                });
              },
            }),
          ),
        ...rest,
      );
    };
    try {
      const result = await fn();
      assert.ok(hits > 0, `Injected ${model}.${method} failure must be reached`);
      return result;
    } finally {
      prisma.$transaction = original;
    }
  }

  async function loadState(orderId) {
    const [order, history, jobs] = await Promise.all([
      prisma.order.findUnique({
        where: { id: orderId },
        include: { payments: true, statusHistory: true },
      }),
      prisma.orderEtaHistory.findMany({
        where: { orderId },
        orderBy: [{ orderVersion: 'asc' }, { calculatedAt: 'asc' }],
      }),
      prisma.orderRoutingJob.findMany({ where: { orderId } }),
    ]);
    return { order, history, jobs };
  }

  function assertInitializedOnce({ order, history, jobs }, expectedVersion) {
    assert.equal(order.status, 'CONFIRMED');
    assert.equal(order.version, expectedVersion);
    assert.ok(order.initialEstimatedDeliveryAt);
    assert.equal(
      order.estimatedDeliveryAt.getTime(),
      order.initialEstimatedDeliveryAt.getTime(),
    );
    assert.equal(order.etaSource, ETA_SOURCES.HAVERSINE_FALLBACK);
    assert.equal(order.routeSource, ROUTE_SOURCES.HAVERSINE_FALLBACK);
    assert.equal(order.etaIsApproximate, true);
    assert.equal(history.length, 1);
    assert.equal(history[0].isInitial, true);
    assert.equal(history[0].orderVersion, expectedVersion);
    assert.equal(history[0].triggerStatus, 'CONFIRMED');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'PENDING');
    assert.equal(jobs[0].expectedStatus, 'CONFIRMED');
    assert.equal(jobs[0].expectedVersion, expectedVersion);
    assert.equal(jobs[0].idempotencyKey, `route-init:${order.id}:v${expectedVersion}`);
  }

  function assertNoEta({ order, history, jobs }) {
    assert.equal(order.initialEstimatedDeliveryAt, null);
    assert.equal(order.estimatedDeliveryAt, null);
    assert.equal(history.length, 0);
    assert.equal(jobs.length, 0);
  }

  /** Backdates this order's job so FIFO claiming picks it, never another order's job. */
  async function claimJobOf(orderId) {
    await prisma.orderRoutingJob.updateMany({
      where: { orderId },
      data: { createdAt: new Date('2000-01-01T00:00:00.000Z') },
    });
    const claimed = await claimNextRoutingJob();
    assert.equal(claimed?.job.orderId, orderId, 'Worker must claim this test order job');
    return claimed;
  }

  try {
    const customer = await createActor('cust', 'CUSTOMER');
    const owner = await createActor('owner', 'RESTAURANT_OWNER');
    const outsider = await createActor('out', 'RESTAURANT_OWNER');

    const address = await prisma.customerAddress.create({
      data: {
        userId: customer.id,
        label: 'Home',
        addressLine1: '10 MG Road',
        city: 'Bengaluru',
        state: 'KA',
        postalCode: '560001',
        latitude: 12.975,
        longitude: 77.605,
      },
    });
    const restaurant = await prisma.restaurant.create({
      data: {
        ownerId: owner.id,
        name: `Stage4C3 Rest ${suffix}`,
        slug: `s4c3-rest-${suffix}`,
        addressLine: '1 MG Road',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
        avgPrepTimeMin: 20,
        verificationStatus: 'APPROVED',
        isActive: true,
        isOpen: true,
        catalogSyncStatus: 'SYNCED',
      },
    });
    createdRestaurantIds.push(restaurant.id);

    const categoryId = new mongoose.Types.ObjectId().toString();
    const menuItemId = new mongoose.Types.ObjectId().toString();
    const categories = [{ _id: categoryId, restaurantId: restaurant.id, isActive: true, isDeleted: false }];
    const menuItems = [
      {
        _id: menuItemId,
        restaurantId: restaurant.id,
        categoryId,
        name: 'Paneer Tikka',
        basePricePaise: 25000,
        discount: { type: 'NONE', value: 0, isActive: false },
        variants: [],
        customizationGroups: [],
        isAvailable: true,
        isDeleted: false,
      },
    ];
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
    RestaurantCatalog.findOne = (filter) => ({
      lean: async () => ({ restaurantId: filter.restaurantId, operatingHours: [] }),
    });
    MenuCategory.find = () => ({ select: () => ({ lean: async () => categories }) });
    MenuItem.find = () => ({ lean: async () => menuItems });

    const requestOrder = (paymentMethod, idempotencyKey) => {
      createdIdemKeys.push(idempotencyKey);
      return jsonRequest(baseUrl, '/api/orders', {
        token: customer.token,
        headers: { 'Idempotency-Key': idempotencyKey },
        body: {
          restaurantId: restaurant.id,
          deliveryAddressId: address.id,
          items: [{ menuItemId, quantity: 1 }],
          paymentMethod,
        },
      });
    };
    const placeOrder = async (paymentMethod) => {
      const res = await requestOrder(paymentMethod, `4c3-${crypto.randomUUID()}`);
      assert.equal(res.status, 201, JSON.stringify(res.data));
      return res.data.data.order;
    };
    const restaurantAction = (orderId, action, { token = owner.token, body } = {}) =>
      jsonRequest(baseUrl, `/api/restaurants/${restaurant.id}/orders/${orderId}/${action}`, { token, body });
    const cancelByCustomer = (orderId) =>
      jsonRequest(baseUrl, `/api/orders/${orderId}/cancel`, {
        token: customer.token,
        body: { reason: 'Changed my mind' },
      });
    const initiatePayment = async (orderId) => {
      const res = await jsonRequest(baseUrl, '/api/payments/initiate', {
        token: customer.token,
        body: { orderId },
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      const { providerOrderId } = res.data.data;
      const { amount } = await prisma.payment.findFirst({ where: { orderId } });
      return (eventId) => ({
        eventId,
        eventType: 'payment.captured',
        providerOrderId,
        providerPaymentId: `mock_pay_${orderId}`,
        amountPaise: Number(amount.toFixed(2).replace('.', '')),
        currency: 'INR',
      });
    };
    const sendWebhook = (payload) => {
      createdIdemKeys.push(`mock_gateway:${payload.eventId}`);
      const signature = crypto
        .createHmac('sha256', env.paymentWebhookSecret)
        .update(JSON.stringify(payload))
        .digest('hex');
      return jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
        headers: { 'x-mock-signature': signature },
        body: payload,
      });
    };

    // -------------------------------------------------------------------------
    console.log('   A. COD order creation, idempotent replay and rollback...');
    const codKey = `4c3-cod-${suffix}`;
    const codRes = await requestOrder('CASH_ON_DELIVERY', codKey);
    assert.equal(codRes.status, 201, JSON.stringify(codRes.data));
    const codId = codRes.data.data.order.id;
    assert.deepEqual(codRes.data.data.order.restaurant, {
      id: restaurant.id,
      name: restaurant.name,
      slug: restaurant.slug,
      city: restaurant.city,
    });
    const codInitial = await loadState(codId);
    assertInitializedOnce(codInitial, 1);

    const codReplay = await requestOrder('CASH_ON_DELIVERY', codKey);
    assert.equal(codReplay.data.data.order.id, codId);
    assertInitializedOnce(await loadState(codId), 1);

    const rollbackKey = `4c3-rollback-${suffix}`;
    const ordersBefore = await prisma.order.count({ where: { customerId: customer.id } });
    const failedCreate = await withFailingTxWrite('orderRoutingJob', 'create', () =>
      requestOrder('CASH_ON_DELIVERY', rollbackKey),
    );
    assert.equal(failedCreate.status, 500);
    assert.equal(await prisma.order.count({ where: { customerId: customer.id } }), ordersBefore);
    const retriedCreate = await requestOrder('CASH_ON_DELIVERY', rollbackKey);
    assert.equal(retriedCreate.status, 201);
    assertInitializedOnce(await loadState(retriedCreate.data.data.order.id), 1);

    // -------------------------------------------------------------------------
    console.log('   B. Online order gets its ETA only on payment confirmation...');
    const online = await placeOrder('UPI');
    const onlinePending = await loadState(online.id);
    assert.equal(onlinePending.order.status, 'PENDING_PAYMENT');
    assertNoEta(onlinePending);

    const onlineEvent = await initiatePayment(online.id);

    // An unexpected ETA write error must surface and roll the confirmation back.
    const firstEvent = onlineEvent(`evt-b1-${suffix}`);
    const failedConfirm = await withFailingTxWrite('orderEtaHistory', 'create', () => sendWebhook(firstEvent));
    assert.equal(failedConfirm.status, 500);
    const afterFailedConfirm = await loadState(online.id);
    assert.equal(afterFailedConfirm.order.status, 'PENDING_PAYMENT');
    assert.equal(afterFailedConfirm.order.payments[0].status, 'PENDING');
    assertNoEta(afterFailedConfirm);

    const confirmed = await sendWebhook(firstEvent);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
    const onlineConfirmed = await loadState(online.id);
    assertInitializedOnce(onlineConfirmed, 2);
    assert.equal(onlineConfirmed.order.payments[0].status, 'CAPTURED');

    // -------------------------------------------------------------------------
    console.log('   C. Duplicate and concurrent payment notifications...');
    assert.equal((await sendWebhook(firstEvent)).status, 200);
    assert.equal((await sendWebhook(onlineEvent(`evt-c1-${suffix}`))).status, 200);
    const afterDuplicates = await loadState(online.id);
    assertInitializedOnce(afterDuplicates, 2);
    assert.equal(afterDuplicates.order.statusHistory.length, 2);

    const racedOnline = await placeOrder('UPI');
    const racedEvent = await initiatePayment(racedOnline.id);
    const racedResults = await Promise.all([
      sendWebhook(racedEvent(`evt-c2-${suffix}`)),
      sendWebhook(racedEvent(`evt-c3-${suffix}`)),
    ]);
    assert.deepEqual(racedResults.map((r) => r.status), [200, 200]);
    assertInitializedOnce(await loadState(racedOnline.id), 2);

    // -------------------------------------------------------------------------
    console.log('   D. Routing worker upgrade with a mocked provider...');
    const upgrade = await executeClaimedRoutingJob(await claimJobOf(codId), {
      routeFn: async () => googleRoute({ durationSeconds: 420 }),
    });
    assert.equal(upgrade.status, 'SUCCEEDED');
    const upgraded = await loadState(codId);
    const codBaseline = codInitial.order.initialEstimatedDeliveryAt.getTime();
    assert.equal(upgraded.jobs[0].status, 'SUCCEEDED');
    assert.equal(upgraded.order.version, 1);
    assert.equal(upgraded.order.routeDurationSeconds, 420);
    assert.equal(upgraded.order.routeIsApproximate, false);
    assert.equal(upgraded.order.etaSource, ETA_SOURCES.GOOGLE_ROUTES);
    assert.equal(upgraded.order.initialEstimatedDeliveryAt.getTime(), codBaseline);
    assert.equal(upgraded.history.length, 2);

    // The restaurant accepts while the provider call is in flight: the job was queued for
    // version 2, but the route is applied to the current version 3 state.
    const midFlight = await executeClaimedRoutingJob(await claimJobOf(online.id), {
      routeFn: async () => {
        assert.equal((await restaurantAction(online.id, 'accept')).status, 200);
        return googleRoute({ durationSeconds: 300 });
      },
    });
    assert.equal(midFlight.status, 'SUCCEEDED');
    assert.equal(midFlight.triggerStatus, 'PREPARING');
    assert.equal(midFlight.orderVersion, 3);
    assert.equal((await loadState(online.id)).order.routeDurationSeconds, 300);

    // -------------------------------------------------------------------------
    console.log('   E. Restaurant lifecycle recalculation...');
    assert.equal((await restaurantAction(codId, 'accept', { token: outsider.token })).status, 403);
    assert.equal((await loadState(codId)).history.length, 2);

    const acceptRace = await Promise.all([
      restaurantAction(codId, 'accept'),
      restaurantAction(codId, 'prepare'),
    ]);
    assert.deepEqual(acceptRace.map((r) => r.status).sort(), [200, 409]);
    const preparing = await loadState(codId);
    assert.equal(preparing.order.status, 'PREPARING');
    assert.equal(preparing.order.version, 2);
    assert.equal(preparing.history.length, 3);
    const preparingEta = preparing.history[2];
    assert.equal(preparingEta.triggerStatus, 'PREPARING');
    assert.equal(preparingEta.orderVersion, 2);
    assert.equal(preparingEta.isInitial, false);
    assert.equal(preparingEta.restaurantToCustomerSeconds, 420, 'Persisted provider route is reused');
    assert.equal(preparingEta.isApproximate, false);
    assert.equal(
      preparing.order.estimatedDeliveryAt.getTime(),
      preparingEta.estimatedDeliveryAt.getTime(),
    );

    assert.equal((await restaurantAction(codId, 'ready')).status, 200);
    assert.equal((await restaurantAction(codId, 'ready')).status, 409);
    const ready = await loadState(codId);
    assert.equal(ready.order.status, 'READY_FOR_PICKUP');
    assert.equal(ready.order.version, 3);
    assert.equal(ready.history.length, 4);
    assert.equal(ready.history[3].triggerStatus, 'READY_FOR_PICKUP');
    assert.equal(ready.history[3].remainingPrepSeconds, 0);
    assert.ok(ready.order.estimatedDeliveryAt < preparing.order.estimatedDeliveryAt);
    assert.equal(ready.order.initialEstimatedDeliveryAt.getTime(), codBaseline);
    assert.equal(ready.jobs.length, 1);

    // Without a provider route, the persisted fallback route is kept.
    const fallbackId = retriedCreate.data.data.order.id;
    const fallbackBefore = await loadState(fallbackId);
    assert.equal((await restaurantAction(fallbackId, 'accept')).status, 200);
    const fallbackAfter = await loadState(fallbackId);
    assert.equal(fallbackAfter.history.length, 2);
    assert.equal(fallbackAfter.history[1].routeSource, ROUTE_SOURCES.HAVERSINE_FALLBACK);
    assert.equal(
      fallbackAfter.history[1].restaurantToCustomerSeconds,
      fallbackBefore.order.routeDurationSeconds,
    );
    assert.equal(
      fallbackAfter.order.initialEstimatedDeliveryAt.getTime(),
      fallbackBefore.order.initialEstimatedDeliveryAt.getTime(),
    );

    // -------------------------------------------------------------------------
    console.log('   F. Cancellation and rejection cancel open routing jobs atomically...');
    const pendingCancel = await placeOrder('CASH_ON_DELIVERY');
    const failedCancel = await withFailingTxWrite('orderRoutingJob', 'updateMany', () =>
      cancelByCustomer(pendingCancel.id),
    );
    assert.equal(failedCancel.status, 500);
    assertInitializedOnce(await loadState(pendingCancel.id), 1);

    assert.equal((await cancelByCustomer(pendingCancel.id)).status, 200);
    const cancelled = await loadState(pendingCancel.id);
    assert.equal(cancelled.order.status, 'CANCELLED');
    assert.equal(cancelled.order.version, 2);
    assert.equal(cancelled.jobs[0].status, 'CANCELLED');
    assert.ok(cancelled.jobs[0].processedAt);
    assert.equal(cancelled.history.length, 1);

    assert.equal((await cancelByCustomer(pendingCancel.id)).status, 409);
    assert.deepEqual(await loadState(pendingCancel.id), cancelled);

    // PROCESSING: the customer cancels while the provider call is in flight.
    const processingCancel = await placeOrder('CASH_ON_DELIVERY');
    const lateRoute = await executeClaimedRoutingJob(await claimJobOf(processingCancel.id), {
      routeFn: async () => {
        assert.equal((await cancelByCustomer(processingCancel.id)).status, 200);
        return googleRoute();
      },
    });
    assert.equal(lateRoute.status, 'LEASE_LOST');
    const afterLateRoute = await loadState(processingCancel.id);
    assert.equal(afterLateRoute.order.status, 'CANCELLED');
    assert.equal(afterLateRoute.order.routeSource, ROUTE_SOURCES.HAVERSINE_FALLBACK);
    assert.equal(afterLateRoute.jobs[0].status, 'CANCELLED');
    assert.equal(afterLateRoute.jobs[0].processingExpiresAt, null);
    assert.equal(afterLateRoute.history.length, 1);

    // FAILED: the restaurant rejects while the job waits for its retry.
    const failedReject = await placeOrder('CASH_ON_DELIVERY');
    const transient = await executeClaimedRoutingJob(await claimJobOf(failedReject.id), {
      routeFn: async () => {
        throw new RoutingError('timeout', {
          isTransient: true,
          code: ROUTING_ERROR_CODES.PROVIDER_TIMEOUT,
        });
      },
    });
    assert.equal(transient.status, 'FAILED');
    const rejectBody = { reason: 'Kitchen closed' };
    const outsiderReject = await restaurantAction(failedReject.id, 'reject', {
      token: outsider.token,
      body: rejectBody,
    });
    assert.equal(outsiderReject.status, 403);
    assert.equal((await loadState(failedReject.id)).jobs[0].status, 'FAILED');

    assert.equal((await restaurantAction(failedReject.id, 'reject', { body: rejectBody })).status, 200);
    const rejected = await loadState(failedReject.id);
    assert.equal(rejected.order.status, 'CANCELLED');
    assert.equal(rejected.jobs[0].status, 'CANCELLED');
    assert.equal(rejected.jobs[0].nextRetryAt, null);
    assert.equal((await restaurantAction(failedReject.id, 'reject', { body: rejectBody })).status, 409);
    assert.deepEqual(await loadState(failedReject.id), rejected);

    // A finished job keeps its outcome when its order is cancelled later.
    assert.equal((await restaurantAction(codId, 'reject', { body: rejectBody })).status, 200);
    assert.equal((await loadState(codId)).jobs[0].status, 'SUCCEEDED');

    // -------------------------------------------------------------------------
    console.log('   G. Invalid coordinates never block payment confirmation...');
    const badCoords = await placeOrder('UPI');
    const badEvent = await initiatePayment(badCoords.id);
    await prisma.order.update({ where: { id: badCoords.id }, data: { deliveryLat: 95 } });

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (message) => warnings.push(String(message));
    let badConfirm;
    let badAccept;
    try {
      badConfirm = await sendWebhook(badEvent(`evt-g1-${suffix}`));
      badAccept = await restaurantAction(badCoords.id, 'accept');
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(badConfirm.status, 200, JSON.stringify(badConfirm.data));
    assert.equal(badAccept.status, 200, JSON.stringify(badAccept.data));
    const diagnostics = warnings.filter((w) => w.includes(badCoords.id));
    assert.equal(diagnostics.length, 2);
    assert.ok(diagnostics.every((w) => w.endsWith(': INVALID_COORDINATES')));

    const badState = await loadState(badCoords.id);
    assert.equal(badState.order.status, 'PREPARING');
    assert.equal(badState.order.payments[0].status, 'CAPTURED');
    assertNoEta(badState);

    const repair = () =>
      repairMissingOrderEtas({ prismaClient: prisma, orderIds: [badCoords.id], logger: silentLogger });
    const blockedRepair = await repair();
    assert.equal(blockedRepair.initialized, 0);
    assert.equal(blockedRepair.invalidCoordinates.length, 1);

    await prisma.order.update({ where: { id: badCoords.id }, data: { deliveryLat: 12.975 } });
    assert.equal((await repair()).initialized, 1);
    assert.equal((await repair()).scanned, 0);
    const repaired = await loadState(badCoords.id);
    assert.ok(repaired.order.initialEstimatedDeliveryAt);
    assert.equal(repaired.history.length, 1);
    assert.equal(repaired.history[0].isInitial, true);
    assert.equal(repaired.jobs.length, 1);
    assert.equal(repaired.jobs[0].status, 'PENDING');
    assert.equal(repaired.jobs[0].expectedVersion, repaired.order.version);

    console.log('SUCCESS: All Stage 4C.3 order lifecycle and ETA integration tests passed.');
  } finally {
    if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    else delete mongoose.connection.readyState;
    RestaurantCatalog.findOne = origCatFindOne;
    MenuCategory.find = origMenuCatFind;
    MenuItem.find = origMenuItemFind;

    await new Promise((resolve) => server.close(resolve));

    // Only rows owned by this run's users and restaurants are removed; ETA history,
    // routing jobs, status history and items cascade from their orders.
    if (createdUserIds.length > 0) {
      const ownOrders = { customerId: { in: createdUserIds } };
      await prisma.refundRequest.deleteMany({ where: { order: ownOrders } }).catch(() => {});
      await prisma.payment.deleteMany({ where: { order: ownOrders } }).catch(() => {});
      await prisma.order.deleteMany({ where: ownOrders }).catch(() => {});
      await prisma.restaurant.deleteMany({ where: { id: { in: createdRestaurantIds } } }).catch(() => {});
      await prisma.customerAddress.deleteMany({ where: { userId: { in: createdUserIds } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
    }
    if (createdIdemKeys.length > 0) {
      await prisma.idempotencyRecord
        .deleteMany({ where: { idempotencyKey: { in: createdIdemKeys } } })
        .catch(() => {});
    }
    for (const sess of createdSessions) {
      await revokeUserSession(sess.userId, sess.familyId).catch(() => {});
    }

    await releaseIsolatedStores(getRedisClient());
    await disconnectRedis();
    await disconnectMySQL();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
