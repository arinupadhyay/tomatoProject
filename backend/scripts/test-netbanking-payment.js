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
import { createSession, revokeUserSession } from '../src/services/session.service.js';
import { signAccessToken } from '../src/utils/jwt.js';
import { createOrderSchema } from '../src/validators/order.validator.js';

if (!env.jwtAccessSecret) {
  env.jwtAccessSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.jwtRefreshSecret) {
  env.jwtRefreshSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.paymentWebhookSecret) {
  env.paymentWebhookSecret = 'test-netbanking-webhook-secret';
}
// Never let this suite reach a real provider, whatever PAYMENT_PROVIDER says.
env.paymentProvider = 'mock_gateway';

const INVALID_METHODS = [
  'netbanking',
  'net_banking',
  'NET-BANKING',
  'NET BANKING',
  ' NETBANKING ',
  'CASH',
  'BITCOIN',
  '',
  null,
  ['NETBANKING'],
];

const sign = (content) =>
  crypto.createHmac('sha256', env.paymentWebhookSecret).update(content).digest('hex');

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

function runValidatorTests() {
  console.log('1. [UNIT] Payment method validation and normalization...');
  const parse = (paymentMethod) =>
    createOrderSchema.body.safeParse({
      restaurantId: crypto.randomUUID(),
      deliveryAddressId: crypto.randomUUID(),
      items: [{ menuItemId: 'a'.repeat(24), quantity: 1 }],
      paymentMethod,
    });

  for (const [input, expected] of [
    ['NETBANKING', 'NET_BANKING'],
    ['NET_BANKING', 'NET_BANKING'],
    ['UPI', 'UPI'],
    ['CARD', 'CARD'],
    ['WALLET', 'WALLET'],
    ['CASH_ON_DELIVERY', 'CASH_ON_DELIVERY'],
  ]) {
    const result = parse(input);
    assert.equal(result.success, true, `${input} must be accepted`);
    assert.equal(result.data.paymentMethod, expected);
  }
  // Left out, the method is UPI. A null or unknown one is still refused below.
  assert.equal(parse(undefined).data?.paymentMethod, 'UPI');
  for (const input of INVALID_METHODS) {
    assert.equal(parse(input).success, false, `${JSON.stringify(input)} must be rejected`);
  }
}

async function runIntegrationTests() {
  console.log('2. [LIVE MYSQL/REDIS + MOCKED MONGOOSE AND PAYMENT GATEWAY] Net banking payment flow...');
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

  async function createUser(tag, role) {
    const user = await prisma.user.create({
      data: {
        email: `netbanking_${tag}_${suffix}@example.com`,
        phone: `+17${Math.floor(1000000000 + Math.random() * 8999999999)}`,
        fullName: `Net banking ${tag}`,
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
        roles: { create: [{ role }] },
      },
    });
    createdUserIds.push(user.id);
    return user;
  }

  try {
    const customer = await createUser('cust', 'CUSTOMER');
    const owner = await createUser('owner', 'RESTAURANT_OWNER');
    const { sessionId } = await createSession({
      userId: customer.id,
      initialJti: crypto.randomUUID(),
      activeRole: 'CUSTOMER',
      ttlSeconds: 3600,
      deviceInfo: 'test-netbanking-payment',
      ip: '127.0.0.1',
    });
    createdSessions.push({ familyId: sessionId, userId: customer.id });
    const { token } = signAccessToken({
      userId: customer.id,
      roles: ['CUSTOMER'],
      activeRole: 'CUSTOMER',
      sessionId,
    });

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
        name: `Netbanking Rest ${suffix}`,
        slug: `netbanking-rest-${suffix}`,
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
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
    RestaurantCatalog.findOne = (filter) => ({
      lean: async () => ({ restaurantId: filter.restaurantId, operatingHours: [] }),
    });
    MenuCategory.find = () => ({
      select: () => ({
        lean: async () => [
          { _id: categoryId, restaurantId: restaurant.id, isActive: true, isDeleted: false },
        ],
      }),
    });
    MenuItem.find = () => ({
      lean: async () => [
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
      ],
    });

    const checkout = (paymentMethod, idempotencyKey = `netbanking-${crypto.randomUUID()}`) => {
      createdIdemKeys.push(idempotencyKey);
      return jsonRequest(baseUrl, '/api/orders', {
        token,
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
      const res = await checkout(paymentMethod);
      assert.equal(res.status, 201, JSON.stringify(res.data));
      return res.data.data.order;
    };
    const initiate = (orderId) =>
      jsonRequest(baseUrl, '/api/payments/initiate', { token, body: { orderId } });
    const verify = (orderId, providerOrderId, signature) => {
      const providerPaymentId = `mock_pay_${orderId}`;
      return jsonRequest(baseUrl, '/api/payments/verify', {
        token,
        body: {
          orderId,
          providerOrderId,
          providerPaymentId,
          signature: signature ?? sign(`${providerOrderId}|${providerPaymentId}`),
        },
      });
    };
    const sendWebhook = (payload, signature = sign(JSON.stringify(payload))) => {
      createdIdemKeys.push(`mock_gateway:${payload.eventId}`);
      return jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
        headers: { 'x-mock-signature': signature },
        body: payload,
      });
    };
    const loadOrder = (orderId) =>
      prisma.order.findUnique({
        where: { id: orderId },
        include: { payments: true, statusHistory: true, refundRequests: true },
      });
    const assertPendingOnce = async (orderId, method) => {
      const order = await loadOrder(orderId);
      assert.equal(order.status, 'PENDING_PAYMENT');
      assert.equal(order.payments.length, 1);
      assert.equal(order.payments[0].method, method);
      assert.equal(order.payments[0].status, 'PENDING');
      return order;
    };
    const assertCapturedOnce = async (orderId, method) => {
      const order = await loadOrder(orderId);
      assert.equal(order.status, 'CONFIRMED');
      assert.equal(order.version, 2);
      assert.equal(order.payments.length, 1);
      assert.equal(order.payments[0].method, method);
      assert.equal(order.payments[0].status, 'CAPTURED');
      assert.equal(order.payments[0].version, 2);
      assert.ok(order.payments[0].paidAt);
      assert.equal(order.statusHistory.length, 2);
      assert.equal(order.refundRequests.length, 0);
      return order;
    };

    console.log('   A. NETBANKING checkout persists NET_BANKING...');
    const legacyKey = `netbanking-legacy-${suffix}`;
    const created = await checkout('NETBANKING', legacyKey);
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const legacy = created.data.data.order;
    assert.equal(legacy.payments[0].method, 'NET_BANKING');
    const pending = await assertPendingOnce(legacy.id, 'NET_BANKING');
    assert.equal(pending.payments[0].provider, 'mock_gateway');
    assert.equal(pending.statusHistory[0].metadataJson.paymentMethod, 'NET_BANKING');
    const [rawPayment] = await prisma.$queryRaw`
      SELECT method FROM payments WHERE orderId = ${legacy.id}
    `;
    assert.equal(rawPayment.method, 'NET_BANKING');

    console.log('   B. Checkout idempotency holds across both spellings...');
    const ordersBefore = await prisma.order.count({ where: { customerId: customer.id } });
    for (const spelling of ['NETBANKING', 'NET_BANKING']) {
      const replay = await checkout(spelling, legacyKey);
      assert.equal(replay.status, 201, JSON.stringify(replay.data));
      assert.equal(replay.data.replayed, true);
      assert.equal(replay.data.data.order.id, legacy.id);
    }
    const mismatch = await checkout('UPI', legacyKey);
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.data.code, 'IDEMPOTENCY_KEY_MISMATCH');
    assert.equal(await prisma.order.count({ where: { customerId: customer.id } }), ordersBefore);
    await assertPendingOnce(legacy.id, 'NET_BANKING');

    console.log('   C. Payment initialization...');
    const initiated = await initiate(legacy.id);
    assert.equal(initiated.status, 200, JSON.stringify(initiated.data));
    const { providerOrderId } = initiated.data.data;
    assert.ok(providerOrderId);
    assert.equal(initiated.data.data.isSimulated, true);
    assert.equal(initiated.data.data.payment.method, 'NET_BANKING');
    assert.equal(mockPaymentGateway.orders.get(providerOrderId).method, 'NET_BANKING');
    const initiatedAgain = await initiate(legacy.id);
    assert.equal(initiatedAgain.status, 200);
    assert.equal(initiatedAgain.data.data.providerOrderId, providerOrderId);
    assert.equal((await loadOrder(legacy.id)).payments[0].providerOrderId, providerOrderId);

    console.log('   D. Client verification confirms only with a valid signature...');
    assert.equal((await verify(legacy.id, providerOrderId, '0'.repeat(64))).status, 401);
    await assertPendingOnce(legacy.id, 'NET_BANKING');
    const verified = await verify(legacy.id, providerOrderId);
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    assert.equal(verified.data.data.payment.method, 'NET_BANKING');
    assert.equal(verified.data.data.payment.status, 'CAPTURED');
    await assertCapturedOnce(legacy.id, 'NET_BANKING');
    const fetched = await jsonRequest(baseUrl, `/api/orders/${legacy.id}`, { method: 'GET', token });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.data.data.order.payments[0].method, 'NET_BANKING');

    console.log('   E. Webhook confirmation and duplicate notifications...');
    const viaWebhook = await placeOrder('NETBANKING');
    const webhookInit = await initiate(viaWebhook.id);
    assert.equal(webhookInit.status, 200, JSON.stringify(webhookInit.data));
    const event = (eventId) => ({
      eventId: `evt-netbanking-${eventId}-${suffix}`,
      eventType: 'payment.captured',
      providerOrderId: webhookInit.data.data.providerOrderId,
      providerPaymentId: `mock_pay_${viaWebhook.id}`,
      amountPaise: webhookInit.data.data.amountPaise,
      currency: 'INR',
    });
    assert.equal((await sendWebhook(event('forged'), '0'.repeat(64))).status, 401);
    const wrongAmount = await sendWebhook({ ...event('amount'), amountPaise: 1 });
    assert.equal(wrongAmount.status, 400);
    assert.equal(wrongAmount.data.code, 'PAYMENT_AMOUNT_MISMATCH');
    await assertPendingOnce(viaWebhook.id, 'NET_BANKING');

    const captured = await sendWebhook(event('first'));
    assert.equal(captured.status, 200, JSON.stringify(captured.data));
    assert.equal(captured.data.data.payment.method, 'NET_BANKING');
    const afterCapture = await assertCapturedOnce(viaWebhook.id, 'NET_BANKING');

    const sameEvent = await sendWebhook(event('first'));
    assert.equal(sameEvent.status, 200);
    assert.equal(sameEvent.data.replayed, true);
    const newEvent = await sendWebhook(event('second'));
    assert.equal(newEvent.status, 200);
    assert.equal(newEvent.data.data.ignored, true);
    const lateVerify = await verify(viaWebhook.id, event('x').providerOrderId);
    assert.equal(lateVerify.status, 200, JSON.stringify(lateVerify.data));
    assert.equal(lateVerify.data.data.ignored, true);
    assert.deepEqual(await assertCapturedOnce(viaWebhook.id, 'NET_BANKING'), afterCapture);

    console.log('   F. Canonical NET_BANKING and the other online methods...');
    for (const method of ['NET_BANKING', 'UPI', 'CARD', 'WALLET']) {
      const order = await placeOrder(method);
      await assertPendingOnce(order.id, method);
      const init = await initiate(order.id);
      assert.equal(init.status, 200, JSON.stringify(init.data));
      assert.equal(mockPaymentGateway.orders.get(init.data.data.providerOrderId).method, method);
      const paid = await verify(order.id, init.data.data.providerOrderId);
      assert.equal(paid.status, 200, JSON.stringify(paid.data));
      await assertCapturedOnce(order.id, method);
    }

    console.log('   G. Cash on Delivery stays outside the gateway...');
    const codPlaced = await placeOrder('CASH_ON_DELIVERY');
    const cod = await loadOrder(codPlaced.id);
    assert.equal(cod.status, 'CONFIRMED');
    assert.equal(cod.payments.length, 1);
    assert.equal(cod.payments[0].method, 'CASH_ON_DELIVERY');
    assert.equal(cod.payments[0].provider, 'cod');
    assert.equal(cod.payments[0].status, 'PENDING');
    assert.equal((await initiate(cod.id)).status, 409);

    console.log('   H. Unsupported payment methods are rejected...');
    const beforeInvalid = await prisma.order.count({ where: { customerId: customer.id } });
    for (const input of INVALID_METHODS) {
      const res = await checkout(input);
      assert.equal(res.status, 400, `${JSON.stringify(input)} must be rejected`);
      assert.equal(res.data.code, 'VALIDATION_ERROR');
      assert.deepEqual(res.data.details.map((d) => d.field), ['paymentMethod']);
    }
    assert.equal(await prisma.order.count({ where: { customerId: customer.id } }), beforeInvalid);

    console.log('SUCCESS: All net banking payment method tests passed (simulated gateway only).');
  } finally {
    if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    else delete mongoose.connection.readyState;
    RestaurantCatalog.findOne = origCatFindOne;
    MenuCategory.find = origMenuCatFind;
    MenuItem.find = origMenuItemFind;

    await new Promise((resolve) => server.close(resolve));

    // Only rows owned by this run's users, restaurants and idempotency keys are removed.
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

async function runTests() {
  runValidatorTests();
  await runIntegrationTests();
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
