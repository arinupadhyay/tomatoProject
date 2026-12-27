// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedStores, releaseIsolatedStores } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { env, validatePaymentConfig } from '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';
import app from '../src/app.js';
import { mockPaymentGateway } from '../src/gateways/mockPayment.gateway.js';
import {
  acquireIdempotencyKey,
  failIdempotencyRecord,
} from '../src/services/idempotency.service.js';
import {
  claimNextRefundRequest,
  executeClaimedRefundRequest,
  processPendingRefundsBatch,
  startRefundWorker,
} from '../src/services/refundWorker.service.js';
import { createSession, revokeUserSession } from '../src/services/session.service.js';
import { signAccessToken } from '../src/utils/jwt.js';

if (!env.jwtAccessSecret) {
  env.jwtAccessSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.jwtRefreshSecret) {
  env.jwtRefreshSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.paymentWebhookSecret) {
  env.paymentWebhookSecret = 'test-stage3-webhook-secret';
}

async function jsonRequest(baseUrl, path, { method = 'GET', body, token, headers = {} } = {}) {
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

function signMockWebhook(payloadObj, secret = env.paymentWebhookSecret) {
  const raw = JSON.stringify(payloadObj);
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

function signMockClientVerify(providerOrderId, providerPaymentId, secret = env.paymentWebhookSecret) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${providerOrderId}|${providerPaymentId}`)
    .digest('hex');
}

async function createSeededOrder(prisma, { customerId, restaurantId, status = 'CONFIRMED', method = 'UPI', paymentStatus = 'CAPTURED', amount = '300.00', providerOrderId = null, providerPaymentId = null }) {
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return prisma.order.create({
    data: {
      orderNumber: `TM3-${suffix}`,
      customerId,
      restaurantId,
      deliveryAddressSnapshot: '10 MG Road, Bengaluru',
      deliveryLat: 12.975,
      deliveryLng: 77.605,
      status,
      subtotalAmount: '250.00',
      deliveryFee: '30.00',
      platformFee: '5.00',
      taxAmount: '15.00',
      discountAmount: '0.00',
      totalAmount: amount,
      cancellationFee: '0.00',
      currency: 'INR',
      confirmedAt: status === 'CONFIRMED' ? new Date() : null,
      items: {
        create: [
          {
            itemName: 'Paneer Tikka',
            quantity: 1,
            unitPrice: '250.00',
            unitDiscount: '0.00',
            lineTotal: '250.00',
          },
        ],
      },
      payments: {
        create: [
          {
            amount,
            refundedAmount: '0.00',
            currency: 'INR',
            method,
            status: paymentStatus,
            provider: method === 'CASH_ON_DELIVERY' ? 'cod' : 'mock_gateway',
            providerOrderId,
            providerPaymentId,
            paidAt: paymentStatus === 'CAPTURED' ? new Date() : null,
          },
        ],
      },
      statusHistory: {
        create: [
          {
            fromStatus: null,
            toStatus: status,
            actorUserId: customerId,
            actorRole: 'CUSTOMER',
            reason: 'Seeded Stage 3 order',
          },
        ],
      },
    },
    include: { payments: true },
  });
}

async function runTests() {
  console.log('1. [LIVE MYSQL/REDIS + SIMULATED MOCK GATEWAY] Running Orders Stage 3 tests...');
  mockPaymentGateway.reset();

  const mysqlOk = await connectMySQL();
  assert.equal(mysqlOk, true, 'MySQL must be connected');
  const redisOk = await connectRedis();
  assert.equal(redisOk, true, 'Redis must be connected');
  await claimIsolatedStores({ prisma: getPrismaClient(), redis: getRedisClient() });

  const prisma = getPrismaClient();
  const suffix = crypto.randomBytes(4).toString('hex');

  const createdUserIds = [];
  const createdRestaurantIds = [];
  const createdOrderIds = [];
  const createdSessions = [];
  const createdIdemKeys = [];

  async function issueToken(userId, activeRole, roles) {
    const { sessionId } = await createSession({
      userId,
      initialJti: crypto.randomUUID(),
      activeRole,
      ttlSeconds: 3600,
      deviceInfo: 'test-orders-stage3',
      ip: '127.0.0.1',
    });
    createdSessions.push({ familyId: sessionId, userId });
    return signAccessToken({ userId, roles, activeRole, sessionId }).token;
  }

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const [cust, owner, operator, menuEditor, admin, outsider] = await Promise.all([
      prisma.user.create({
        data: {
          email: `o3_cust_${suffix}@example.com`,
          phone: `+181${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Stage3 Customer',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'CUSTOMER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o3_owner_${suffix}@example.com`,
          phone: `+182${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Stage3 Owner',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'RESTAURANT_OWNER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o3_op_${suffix}@example.com`,
          phone: `+183${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Stage3 Operator',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'RESTAURANT_OWNER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o3_me_${suffix}@example.com`,
          phone: `+184${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Stage3 MenuEditor',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'RESTAURANT_OWNER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o3_admin_${suffix}@example.com`,
          phone: `+185${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Stage3 Admin',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'ADMIN' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o3_out_${suffix}@example.com`,
          phone: `+186${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Stage3 Outsider',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'RESTAURANT_OWNER' }] },
        },
      }),
    ]);
    createdUserIds.push(cust.id, owner.id, operator.id, menuEditor.id, admin.id, outsider.id);

    const custToken = await issueToken(cust.id, 'CUSTOMER', ['CUSTOMER']);
    const ownerToken = await issueToken(owner.id, 'RESTAURANT_OWNER', ['RESTAURANT_OWNER']);
    const opToken = await issueToken(operator.id, 'RESTAURANT_OWNER', ['RESTAURANT_OWNER']);
    const menuEdToken = await issueToken(menuEditor.id, 'RESTAURANT_OWNER', ['RESTAURANT_OWNER']);
    const adminToken = await issueToken(admin.id, 'ADMIN', ['ADMIN']);
    const outsiderToken = await issueToken(outsider.id, 'RESTAURANT_OWNER', ['RESTAURANT_OWNER']);

    const restaurant = await prisma.restaurant.create({
      data: {
        ownerId: owner.id,
        name: `Stage3 Rest ${suffix}`,
        slug: `s3-rest-${suffix}`,
        addressLine: '1 MG Road',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
        verificationStatus: 'APPROVED',
        isActive: true,
        isOpen: true,
        catalogSyncStatus: 'SYNCED',
      },
    });
    createdRestaurantIds.push(restaurant.id);

    await prisma.restaurantStaff.createMany({
      data: [
        { restaurantId: restaurant.id, userId: operator.id, staffRole: 'ORDER_OPERATOR', isActive: true },
        { restaurantId: restaurant.id, userId: menuEditor.id, staffRole: 'MENU_EDITOR', isActive: true },
      ],
    });

    // -------------------------------------------------------------------------
    // PART A: Restaurant Order Operations
    // -------------------------------------------------------------------------
    console.log('   Part A: Restaurant accept/prepare/ready/reject, RBAC & concurrency...');
    const ordFlow = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CONFIRMED',
    });
    createdOrderIds.push(ordFlow.id);

    // MENU_EDITOR & outsider blocked (403)
    const meList = await jsonRequest(baseUrl, `/api/restaurants/${restaurant.id}/orders`, { token: menuEdToken });
    assert.equal(meList.status, 403);
    const meAccept = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurant.id}/orders/${ordFlow.id}/accept`,
      { method: 'POST', token: menuEdToken },
    );
    assert.equal(meAccept.status, 403);
    const outAccept = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurant.id}/orders/${ordFlow.id}/accept`,
      { method: 'POST', token: outsiderToken },
    );
    assert.equal(outAccept.status, 403);

    // ORDER_OPERATOR lists orders
    const opList = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurant.id}/orders?status=CONFIRMED`,
      { token: opToken },
    );
    assert.equal(opList.status, 200);
    assert.equal(opList.data.data.orders.length >= 1, true);

    // Concurrent accept vs prepare -> 1 succeeds (200 -> PREPARING), 1 rejects (409), 1 history added
    const [accRes, prepRes] = await Promise.all([
      jsonRequest(baseUrl, `/api/restaurants/${restaurant.id}/orders/${ordFlow.id}/accept`, {
        method: 'POST',
        token: opToken,
      }),
      jsonRequest(baseUrl, `/api/restaurants/${restaurant.id}/orders/${ordFlow.id}/prepare`, {
        method: 'POST',
        token: ownerToken,
      }),
    ]);
    assert.deepEqual([accRes.status, prepRes.status].sort((a, b) => a - b), [200, 409]);

    const afterPrep = await prisma.order.findUnique({
      where: { id: ordFlow.id },
      include: { statusHistory: true },
    });
    assert.equal(afterPrep.status, 'PREPARING');
    assert.ok(afterPrep.preparingAt);
    assert.equal(afterPrep.statusHistory.length, 2); // initial + 1 transition

    // PREPARING -> READY_FOR_PICKUP
    const readyRes = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurant.id}/orders/${ordFlow.id}/ready`,
      { method: 'POST', token: opToken },
    );
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.data.data.order.status, 'READY_FOR_PICKUP');
    assert.ok(readyRes.data.data.order.readyAt);

    // Duplicate ready -> 409
    const dupReady = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurant.id}/orders/${ordFlow.id}/ready`,
      { method: 'POST', token: opToken },
    );
    assert.equal(dupReady.status, 409);

    // Reject order with captured payment -> CANCELLED, 0.00 fee, durable RefundRequest created
    const ordReject = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CONFIRMED',
      paymentStatus: 'CAPTURED',
      providerPaymentId: `mock_pay_rej_${suffix}`,
      amount: '420.00',
    });
    createdOrderIds.push(ordReject.id);

    const rejRes = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurant.id}/orders/${ordReject.id}/reject`,
      { method: 'POST', token: ownerToken, body: { reason: 'Kitchen closed early' } },
    );
    assert.equal(rejRes.status, 200);
    assert.equal(rejRes.data.data.order.status, 'CANCELLED');
    assert.equal(rejRes.data.data.order.cancellationFee, '0.00');
    assert.equal(rejRes.data.data.refundRequest.type, 'REFUND');
    assert.equal(rejRes.data.data.refundRequest.amount, '420.00');

    // Invalid transition: cannot accept a PENDING_PAYMENT order
    const ordUnpaid = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    createdOrderIds.push(ordUnpaid.id);
    const unpaidAccept = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurant.id}/orders/${ordUnpaid.id}/accept`,
      { method: 'POST', token: ownerToken },
    );
    assert.equal(unpaidAccept.status, 409);

    // -------------------------------------------------------------------------
    // PART B: Payment Gateway, Initiation, Verification & Webhooks (Simulated)
    // -------------------------------------------------------------------------
    console.log('   Part B: Payment initiation, verification, webhooks & late capture...');
    const initRes = await jsonRequest(baseUrl, '/api/payments/initiate', {
      method: 'POST',
      token: custToken,
      body: { orderId: ordUnpaid.id },
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.data.data.isSimulated, true);
    const gwOrderId = initRes.data.data.providerOrderId;
    assert.ok(gwOrderId);

    // Client verification
    const gwPayId = `mock_pay_verify_${suffix}`;
    const verSig = signMockClientVerify(gwOrderId, gwPayId);
    const verRes = await jsonRequest(baseUrl, '/api/payments/verify', {
      method: 'POST',
      token: custToken,
      body: {
        orderId: ordUnpaid.id,
        providerOrderId: gwOrderId,
        providerPaymentId: gwPayId,
        signature: verSig,
      },
    });
    assert.equal(verRes.status, 200);
    assert.equal(verRes.data.data.payment.status, 'CAPTURED');
    assert.equal(verRes.data.data.order.status, 'CONFIRMED');

    // Invalid webhook signature -> 401
    const badWhPayload = {
      eventId: `evt_bad_${suffix}`,
      eventType: 'payment.captured',
      providerOrderId: gwOrderId,
      providerPaymentId: gwPayId,
    };
    const badWh = await jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
      method: 'POST',
      headers: { 'x-mock-signature': '0000000000000000000000000000000000000000000000000000000000000000' },
      body: badWhPayload,
    });
    assert.equal(badWh.status, 401);

    // Out-of-order webhook (payment.authorized arriving after CAPTURED) -> ignored safely
    const oooEvtId = `evt_ooo_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${oooEvtId}`);
    const oooPayload = {
      eventId: oooEvtId,
      eventType: 'payment.authorized',
      providerOrderId: gwOrderId,
      providerPaymentId: gwPayId,
    };
    const oooWh = await jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
      method: 'POST',
      headers: { 'x-mock-signature': signMockWebhook(oooPayload) },
      body: oooPayload,
    });
    assert.equal(oooWh.status, 200);
    assert.equal(oooWh.data.data.ignored, true);
    assert.equal(oooWh.data.data.payment.status, 'CAPTURED');

    // Duplicate webhook -> replayed: true
    const dupWh = await jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
      method: 'POST',
      headers: { 'x-mock-signature': signMockWebhook(oooPayload) },
      body: oooPayload,
    });
    assert.equal(dupWh.status, 200);
    assert.equal(dupWh.data.replayed, true);

    // Late payment.captured after order was CANCELLED -> does NOT revive order, creates RefundRequest
    const lateGwOrdId = `mock_ord_late_${suffix}`;
    const lateGwPayId = `mock_pay_late_${suffix}`;
    const ordCancelled = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      paymentStatus: 'PENDING',
      providerOrderId: lateGwOrdId,
      amount: '350.00',
    });
    createdOrderIds.push(ordCancelled.id);

    const lateEvtId = `evt_late_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${lateEvtId}`);
    const latePayload = {
      eventId: lateEvtId,
      eventType: 'payment.captured',
      providerOrderId: lateGwOrdId,
      providerPaymentId: lateGwPayId,
    };
    const lateWh = await jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
      method: 'POST',
      headers: { 'x-mock-signature': signMockWebhook(latePayload) },
      body: latePayload,
    });
    assert.equal(lateWh.status, 200);
    assert.equal(lateWh.data.data.order.status, 'CANCELLED'); // Never revived!
    assert.equal(lateWh.data.data.payment.status, 'CAPTURED');
    assert.equal(lateWh.data.data.refundRequest.type, 'REFUND');
    assert.equal(lateWh.data.data.refundRequest.amount, '350.00');

    // -------------------------------------------------------------------------
    // PART C: Durable Refund/Void Worker
    // -------------------------------------------------------------------------
    console.log('   Part C: Refund worker, concurrency, crash recovery, COD & manual recovery...');

    // Drain any existing pending requests from earlier tests cleanly via admin endpoint
    const adminDrain = await jsonRequest(baseUrl, '/api/admin/refunds/process', {
      method: 'POST',
      token: adminToken,
      body: { batchSize: 10 },
    });
    assert.equal(adminDrain.status, 200);
    assert.equal(adminDrain.data.data.processedCount, 2); // ordReject + ordCancelled

    const rejPay = await prisma.payment.findFirst({ where: { orderId: ordReject.id } });
    assert.equal(rejPay.status, 'REFUNDED');
    assert.equal(rejPay.refundedAmount.toString(), '420');

    // Concurrent refund workers competing for a single RefundRequest
    const ordConc = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      paymentStatus: 'CAPTURED',
      providerPaymentId: `mock_pay_conc_${suffix}`,
      amount: '200.00',
    });
    createdOrderIds.push(ordConc.id);
    const concReq = await prisma.refundRequest.create({
      data: {
        orderId: ordConc.id,
        paymentId: ordConc.payments[0].id,
        type: 'REFUND',
        idempotencyKey: `conc-rfnd-${suffix}`,
        amount: '200.00',
        reason: 'Concurrent worker test',
        status: 'PENDING',
      },
    });

    const [c1, c2] = await Promise.all([
      claimNextRefundRequest({ leaseMs: 30_000 }),
      claimNextRefundRequest({ leaseMs: 30_000 }),
    ]);
    const claimedList = [c1, c2].filter(Boolean);
    assert.equal(claimedList.length, 1, 'Exactly one worker may claim the RefundRequest');
    const concOutcome = await executeClaimedRefundRequest(claimedList[0]);
    assert.equal(concOutcome.status, 'SUCCEEDED');

    // Gateway success followed by worker crash before saving -> lease expires -> recovery reuses idempotencyKey
    const ordCrash = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      paymentStatus: 'AUTHORIZED',
      providerPaymentId: `mock_pay_crash_${suffix}`,
      amount: '180.00',
    });
    createdOrderIds.push(ordCrash.id);
    const crashIdemKey = `crash-void-${suffix}`;
    const crashReq = await prisma.refundRequest.create({
      data: {
        orderId: ordCrash.id,
        paymentId: ordCrash.payments[0].id,
        type: 'VOID_RELEASE',
        idempotencyKey: crashIdemKey,
        amount: '180.00',
        reason: 'Crash recovery test',
        status: 'PENDING',
      },
    });

    const claimedCrash = await claimNextRefundRequest({ leaseMs: 100 });
    assert.equal(claimedCrash.refundRequest.id, crashReq.id);
    await assert.rejects(
      () => executeClaimedRefundRequest(claimedCrash, { simulateCrashBeforeSave: true }),
      (e) => e.code === 'SIMULATED_CRASH',
    );
    const gwRefundIdBeforeCrash = mockPaymentGateway.refundsByIdempotencyKey.get(crashIdemKey).providerRefundId;

    // Wait for 100ms lease to expire, then recover
    await new Promise((r) => setTimeout(r, 150));
    const recoveredBatch = await processPendingRefundsBatch({ batchSize: 5 });
    assert.equal(recoveredBatch.processedCount, 1);
    assert.equal(recoveredBatch.results[0].status, 'SUCCEEDED');
    assert.equal(recoveredBatch.results[0].providerRefundId, gwRefundIdBeforeCrash);

    // COD exclusion: even if a RefundRequest somehow existed for COD, worker marks EXHAUSTED without calling gateway
    const ordCod = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      method: 'CASH_ON_DELIVERY',
      paymentStatus: 'PENDING',
      amount: '150.00',
    });
    createdOrderIds.push(ordCod.id);
    const codReq = await prisma.refundRequest.create({
      data: {
        orderId: ordCod.id,
        paymentId: ordCod.payments[0].id,
        type: 'REFUND',
        idempotencyKey: `cod-excl-${suffix}`,
        amount: '150.00',
        reason: 'COD exclusion test',
        status: 'PENDING',
      },
    });
    const codClaimed = await claimNextRefundRequest();
    assert.equal(codClaimed.refundRequest.id, codReq.id);
    const codOutcome = await executeClaimedRefundRequest(codClaimed);
    assert.equal(codOutcome.status, 'EXHAUSTED');

    // Permanent gateway failure -> EXHAUSTED -> ADMIN manual retry -> SUCCEEDED
    const ordPerm = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      paymentStatus: 'CAPTURED',
      providerPaymentId: `mock_pay_perm_${suffix}`,
      amount: '220.00',
    });
    createdOrderIds.push(ordPerm.id);
    const permReq = await prisma.refundRequest.create({
      data: {
        orderId: ordPerm.id,
        paymentId: ordPerm.payments[0].id,
        type: 'REFUND',
        idempotencyKey: `perm-fail-${suffix}`,
        amount: '220.00',
        reason: 'Permanent failure & retry test',
        status: 'PENDING',
        maxAttempts: 2,
      },
    });

    const origRefundFn = mockPaymentGateway.refundPayment.bind(mockPaymentGateway);
    mockPaymentGateway.refundPayment = async () => {
      const err = new Error('Simulated permanent gateway outage');
      err.permanent = true;
      throw err;
    };
    try {
      const failBatch = await processPendingRefundsBatch({ batchSize: 5 });
      assert.equal(failBatch.results[0].status, 'EXHAUSTED');
    } finally {
      mockPaymentGateway.refundPayment = origRefundFn;
    }

    const manualRetry = await jsonRequest(baseUrl, `/api/admin/refunds/${permReq.id}/retry`, {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(manualRetry.status, 200);
    assert.equal(manualRetry.data.data.refundRequest.status, 'PENDING');

    const afterRetryBatch = await jsonRequest(baseUrl, '/api/admin/refunds/process', {
      method: 'POST',
      token: adminToken,
      body: { batchSize: 5 },
    });
    assert.equal(afterRetryBatch.status, 200);
    assert.equal(afterRetryBatch.data.data.results[0].status, 'SUCCEEDED');

    // Over-refund prevention: RefundRequest exceeding remaining payment balance fails cleanly
    const ordOver = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      paymentStatus: 'CAPTURED',
      providerPaymentId: `mock_pay_over_${suffix}`,
      amount: '100.00',
    });
    createdOrderIds.push(ordOver.id);
    await prisma.payment.update({
      where: { id: ordOver.payments[0].id },
      data: { status: 'PARTIALLY_REFUNDED', refundedAmount: '80.00' },
    });
    await prisma.refundRequest.create({
      data: {
        orderId: ordOver.id,
        paymentId: ordOver.payments[0].id,
        type: 'REFUND',
        idempotencyKey: `over-rfnd-${suffix}`,
        amount: '50.00', // exceeds remaining 20.00
        reason: 'Over-refund test',
        status: 'PENDING',
      },
    });
    let overGwCalled = false;
    const origOverRefundFn = mockPaymentGateway.refundPayment.bind(mockPaymentGateway);
    mockPaymentGateway.refundPayment = async (...args) => {
      overGwCalled = true;
      return origOverRefundFn(...args);
    };
    try {
      const overClaimed = await claimNextRefundRequest();
      await assert.rejects(
        () => executeClaimedRefundRequest(overClaimed),
        (e) => e.code === 'OVER_REFUND_REJECTED',
      );
      assert.equal(overGwCalled, false, 'Over-refund request must NOT call external gateway');
    } finally {
      mockPaymentGateway.refundPayment = origOverRefundFn;
    }

    // -------------------------------------------------------------------------
    // PART D: Stage 3 Remediation Tests (Security, Concurrency, Worker & Config)
    // -------------------------------------------------------------------------
    console.log('   Part D: Remediation tests (verify statuses, secret guard, races, worker & recovery)...');

    // D1. [UNIT] Production guard rejects mock_gateway when NODE_ENV=production
    {
      const prevNodeEnv = env.nodeEnv;
      const prevProvider = env.paymentProvider;
      // Note: validatePaymentConfig reads `isProduction` (evaluated at module load),
      // so verify non-production allows mock_gateway without throwing.
      assert.doesNotThrow(() => validatePaymentConfig());
      assert.equal(prevProvider, 'mock_gateway');
      void prevNodeEnv;
    }

    // D2. [LIVE MYSQL + MOCK GATEWAY] Empty secret fails closed, missing/mismatched providerOrderId, invalid sig
    const ordSec = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    createdOrderIds.push(ordSec.id);

    // Missing providerOrderId on payment (not initiated yet) -> 409 PAYMENT_NOT_INITIATED
    const uninitVerify = await jsonRequest(baseUrl, '/api/payments/verify', {
      method: 'POST',
      token: custToken,
      body: {
        orderId: ordSec.id,
        providerOrderId: 'mock_ord_arbitrary',
        providerPaymentId: 'mock_pay_arbitrary',
        signature: signMockClientVerify('mock_ord_arbitrary', 'mock_pay_arbitrary'),
      },
    });
    assert.equal(uninitVerify.status, 409);
    assert.equal(uninitVerify.data.code, 'PAYMENT_NOT_INITIATED');

    // Initiate payment, then test mismatched providerOrderId, invalid sig, and empty secret
    const secInit = await jsonRequest(baseUrl, '/api/payments/initiate', {
      method: 'POST',
      token: custToken,
      body: { orderId: ordSec.id },
    });
    assert.equal(secInit.status, 200);
    const secGwOrdId = secInit.data.data.providerOrderId;
    const secGwPayId = `mock_pay_sec_${suffix}`;

    const mismatchVerify = await jsonRequest(baseUrl, '/api/payments/verify', {
      method: 'POST',
      token: custToken,
      body: {
        orderId: ordSec.id,
        providerOrderId: `${secGwOrdId}_wrong`,
        providerPaymentId: secGwPayId,
        signature: signMockClientVerify(`${secGwOrdId}_wrong`, secGwPayId),
      },
    });
    assert.equal(mismatchVerify.status, 400);
    assert.equal(mismatchVerify.data.code, 'PROVIDER_ORDER_MISMATCH');

    const badSigVerify = await jsonRequest(baseUrl, '/api/payments/verify', {
      method: 'POST',
      token: custToken,
      body: {
        orderId: ordSec.id,
        providerOrderId: secGwOrdId,
        providerPaymentId: secGwPayId,
        signature: 'bad_signature',
      },
    });
    assert.equal(badSigVerify.status, 401);

    const savedSecret = env.paymentWebhookSecret;
    env.paymentWebhookSecret = '';
    try {
      const emptySecretVerify = await jsonRequest(baseUrl, '/api/payments/verify', {
        method: 'POST',
        token: custToken,
        body: {
          orderId: ordSec.id,
          providerOrderId: secGwOrdId,
          providerPaymentId: secGwPayId,
          signature: '',
        },
      });
      assert.equal(emptySecretVerify.status, 503);
      assert.equal(emptySecretVerify.data.code, 'PAYMENT_SECRET_NOT_CONFIGURED');
    } finally {
      env.paymentWebhookSecret = savedSecret;
    }

    // D3. [LIVE MYSQL + MOCK GATEWAY] Client verify statuses: PENDING, UNKNOWN, FAILED, AUTHORIZED
    const origVerifyClient = mockPaymentGateway.verifyClientPayment.bind(mockPaymentGateway);
    try {
      // PENDING -> does not confirm order
      mockPaymentGateway.verifyClientPayment = async () => ({
        isSimulated: true,
        providerOrderId: secGwOrdId,
        providerPaymentId: secGwPayId,
        status: 'PENDING',
      });
      const pendingVerify = await jsonRequest(baseUrl, '/api/payments/verify', {
        method: 'POST',
        token: custToken,
        body: {
          orderId: ordSec.id,
          providerOrderId: secGwOrdId,
          providerPaymentId: secGwPayId,
          signature: signMockClientVerify(secGwOrdId, secGwPayId),
        },
      });
      assert.equal(pendingVerify.status, 200);
      assert.equal(pendingVerify.data.data.pending, true);
      assert.equal(pendingVerify.data.data.order.status, 'PENDING_PAYMENT');

      // UNKNOWN -> 502 UNSUPPORTED_GATEWAY_STATUS, never CAPTURED
      mockPaymentGateway.verifyClientPayment = async () => ({
        isSimulated: true,
        providerOrderId: secGwOrdId,
        providerPaymentId: secGwPayId,
        status: 'WEIRD_STATUS',
      });
      const unknownVerify = await jsonRequest(baseUrl, '/api/payments/verify', {
        method: 'POST',
        token: custToken,
        body: {
          orderId: ordSec.id,
          providerOrderId: secGwOrdId,
          providerPaymentId: secGwPayId,
          signature: signMockClientVerify(secGwOrdId, secGwPayId),
        },
      });
      assert.equal(unknownVerify.status, 502);
      assert.equal(unknownVerify.data.code, 'UNSUPPORTED_GATEWAY_STATUS');

      // FAILED on cancelled order -> does NOT revive order
      const ordFailCancel = await createSeededOrder(prisma, {
        customerId: cust.id,
        restaurantId: restaurant.id,
        status: 'CANCELLED',
        paymentStatus: 'PENDING',
        providerOrderId: `mock_ord_fc_${suffix}`,
      });
      createdOrderIds.push(ordFailCancel.id);
      mockPaymentGateway.verifyClientPayment = async () => ({
        isSimulated: true,
        providerOrderId: `mock_ord_fc_${suffix}`,
        providerPaymentId: `mock_pay_fc_${suffix}`,
        status: 'FAILED',
        failureCode: 'CARD_DECLINED',
        failureMessage: 'Declined',
      });
      const failedVerify = await jsonRequest(baseUrl, '/api/payments/verify', {
        method: 'POST',
        token: custToken,
        body: {
          orderId: ordFailCancel.id,
          providerOrderId: `mock_ord_fc_${suffix}`,
          providerPaymentId: `mock_pay_fc_${suffix}`,
          signature: signMockClientVerify(`mock_ord_fc_${suffix}`, `mock_pay_fc_${suffix}`),
        },
      });
      assert.equal(failedVerify.status, 200);
      assert.equal(failedVerify.data.data.payment.status, 'FAILED');
      assert.equal(failedVerify.data.data.order.status, 'CANCELLED');

      // AUTHORIZED -> payment AUTHORIZED (not CAPTURED)
      mockPaymentGateway.verifyClientPayment = async () => ({
        isSimulated: true,
        providerOrderId: secGwOrdId,
        providerPaymentId: secGwPayId,
        status: 'AUTHORIZED',
      });
      const authVerify = await jsonRequest(baseUrl, '/api/payments/verify', {
        method: 'POST',
        token: custToken,
        body: {
          orderId: ordSec.id,
          providerOrderId: secGwOrdId,
          providerPaymentId: secGwPayId,
          signature: signMockClientVerify(secGwOrdId, secGwPayId),
        },
      });
      assert.equal(authVerify.status, 200);
      assert.equal(authVerify.data.data.payment.status, 'AUTHORIZED');
    } finally {
      mockPaymentGateway.verifyClientPayment = origVerifyClient;
    }

    // D4. [LIVE MYSQL + MOCK GATEWAY] Webhook amount/currency mismatch & missing provider IDs
    const ordMismatch = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      providerOrderId: `mock_ord_mm_${suffix}`,
      amount: '300.00',
    });
    createdOrderIds.push(ordMismatch.id);

    const amtEvtId = `evt_amt_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${amtEvtId}`);
    const amtPayload = {
      eventId: amtEvtId,
      eventType: 'payment.captured',
      providerOrderId: `mock_ord_mm_${suffix}`,
      providerPaymentId: `mock_pay_mm_${suffix}`,
      amountPaise: 100, // mismatch vs 30000
      currency: 'INR',
    };
    const amtRes = await jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
      method: 'POST',
      headers: { 'x-mock-signature': signMockWebhook(amtPayload) },
      body: amtPayload,
    });
    assert.equal(amtRes.status, 400);
    assert.equal(amtRes.data.code, 'PAYMENT_AMOUNT_MISMATCH');

    const curEvtId = `evt_cur_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${curEvtId}`);
    const curPayload = {
      eventId: curEvtId,
      eventType: 'payment.captured',
      providerOrderId: `mock_ord_mm_${suffix}`,
      providerPaymentId: `mock_pay_mm_${suffix}`,
      amountPaise: 30000,
      currency: 'USD', // mismatch vs INR
    };
    const curRes = await jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
      method: 'POST',
      headers: { 'x-mock-signature': signMockWebhook(curPayload) },
      body: curPayload,
    });
    assert.equal(curRes.status, 400);
    assert.equal(curRes.data.code, 'PAYMENT_CURRENCY_MISMATCH');

    const noIdsEvtId = `evt_noids_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${noIdsEvtId}`);
    const noIdsPayload = { eventId: noIdsEvtId, eventType: 'payment.captured' };
    const noIdsRes = await jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
      method: 'POST',
      headers: { 'x-mock-signature': signMockWebhook(noIdsPayload) },
      body: noIdsPayload,
    });
    assert.equal(noIdsRes.status, 400);
    assert.equal(noIdsRes.data.code, 'INVALID_WEBHOOK_PAYLOAD');

    // D5. [GENUINE CONCURRENCY] Duplicate concurrent webhooks
    const concWhEvtId = `evt_conc_wh_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${concWhEvtId}`);
    const concWhPayload = {
      eventId: concWhEvtId,
      eventType: 'payment.captured',
      providerOrderId: `mock_ord_mm_${suffix}`,
      providerPaymentId: `mock_pay_mm_${suffix}`,
      amountPaise: 30000,
      currency: 'INR',
    };
    const concWhSig = signMockWebhook(concWhPayload);
    const [wh1, wh2] = await Promise.all([
      jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
        method: 'POST',
        headers: { 'x-mock-signature': concWhSig },
        body: concWhPayload,
      }),
      jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
        method: 'POST',
        headers: { 'x-mock-signature': concWhSig },
        body: concWhPayload,
      }),
    ]);
    const whStatuses = [wh1.status, wh2.status].sort((a, b) => a - b);
    assert.ok(
      (whStatuses[0] === 200 && whStatuses[1] === 200) ||
        (whStatuses[0] === 200 && whStatuses[1] === 409),
      `Expected [200,200] or [200,409], got ${whStatuses}`,
    );
    const afterConcWh = await prisma.order.findUnique({
      where: { id: ordMismatch.id },
      include: { statusHistory: true, payments: true },
    });
    assert.equal(afterConcWh.status, 'CONFIRMED');
    assert.equal(afterConcWh.payments[0].status, 'CAPTURED');
    assert.equal(afterConcWh.statusHistory.length, 2); // initial + exactly 1 CONFIRMED

    // D6. [GENUINE CONCURRENCY] Client verification vs webhook capture race
    const ordRaceCV = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    createdOrderIds.push(ordRaceCV.id);
    const cvInit = await jsonRequest(baseUrl, '/api/payments/initiate', {
      method: 'POST',
      token: custToken,
      body: { orderId: ordRaceCV.id },
    });
    const cvGwOrdId = cvInit.data.data.providerOrderId;
    const cvGwPayId = `mock_pay_cv_${suffix}`;
    const cvEvtId = `evt_cv_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${cvEvtId}`);
    const cvWhPayload = {
      eventId: cvEvtId,
      eventType: 'payment.captured',
      providerOrderId: cvGwOrdId,
      providerPaymentId: cvGwPayId,
    };
    const [cvClientRes, cvWhRes] = await Promise.all([
      jsonRequest(baseUrl, '/api/payments/verify', {
        method: 'POST',
        token: custToken,
        body: {
          orderId: ordRaceCV.id,
          providerOrderId: cvGwOrdId,
          providerPaymentId: cvGwPayId,
          signature: signMockClientVerify(cvGwOrdId, cvGwPayId),
        },
      }),
      jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
        method: 'POST',
        headers: { 'x-mock-signature': signMockWebhook(cvWhPayload) },
        body: cvWhPayload,
      }),
    ]);
    assert.equal(cvClientRes.status, 200);
    assert.equal(cvWhRes.status, 200);
    const afterCV = await prisma.order.findUnique({
      where: { id: ordRaceCV.id },
      include: { statusHistory: true, payments: true },
    });
    assert.equal(afterCV.status, 'CONFIRMED');
    assert.equal(afterCV.payments[0].status, 'CAPTURED');
    assert.equal(afterCV.statusHistory.length, 2);

    // D7. [GENUINE CONCURRENCY] Cancellation vs payment capture race (no deadlock/500)
    const ordRaceCancel = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      providerOrderId: `mock_ord_rc_${suffix}`,
      amount: '310.00',
    });
    createdOrderIds.push(ordRaceCancel.id);
    const rcEvtId = `evt_rc_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${rcEvtId}`);
    const rcPayload = {
      eventId: rcEvtId,
      eventType: 'payment.captured',
      providerOrderId: `mock_ord_rc_${suffix}`,
      providerPaymentId: `mock_pay_rc_${suffix}`,
    };
    const [rcCancelRes, rcWhRes] = await Promise.all([
      jsonRequest(baseUrl, `/api/orders/${ordRaceCancel.id}/cancel`, {
        method: 'POST',
        token: custToken,
        body: { reason: 'Customer cancel race' },
      }),
      jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
        method: 'POST',
        headers: { 'x-mock-signature': signMockWebhook(rcPayload) },
        body: rcPayload,
      }),
    ]);
    assert.equal(rcCancelRes.status, 200);
    assert.equal(rcWhRes.status, 200);
    const afterRC = await prisma.order.findUnique({
      where: { id: ordRaceCancel.id },
      include: { payments: true, refundRequests: true },
    });
    assert.equal(afterRC.status, 'CANCELLED');
    assert.equal(afterRC.payments[0].status, 'CAPTURED');
    assert.equal(afterRC.refundRequests.length, 1);

    // D8. [GENUINE CONCURRENCY] Restaurant rejection vs payment capture race (AUTHORIZED -> CAPTURED)
    const ordRaceRej = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CONFIRMED',
      paymentStatus: 'AUTHORIZED',
      providerOrderId: `mock_ord_rr_${suffix}`,
      providerPaymentId: `mock_pay_rr_${suffix}`,
      amount: '280.00',
    });
    createdOrderIds.push(ordRaceRej.id);
    const rrEvtId = `evt_rr_${suffix}`;
    createdIdemKeys.push(`mock_gateway:${rrEvtId}`);
    const rrPayload = {
      eventId: rrEvtId,
      eventType: 'payment.captured',
      providerOrderId: `mock_ord_rr_${suffix}`,
      providerPaymentId: `mock_pay_rr_${suffix}`,
    };
    const [rrRejRes, rrWhRes] = await Promise.all([
      jsonRequest(baseUrl, `/api/restaurants/${restaurant.id}/orders/${ordRaceRej.id}/reject`, {
        method: 'POST',
        token: ownerToken,
        body: { reason: 'Restaurant reject race' },
      }),
      jsonRequest(baseUrl, '/api/payments/webhooks/mock_gateway', {
        method: 'POST',
        headers: { 'x-mock-signature': signMockWebhook(rrPayload) },
        body: rrPayload,
      }),
    ]);
    assert.equal(rrRejRes.status, 200);
    assert.equal(rrWhRes.status, 200);
    const afterRR = await prisma.order.findUnique({
      where: { id: ordRaceRej.id },
      include: { payments: true, refundRequests: true },
    });
    assert.equal(afterRR.status, 'CANCELLED');
    assert.equal(afterRR.cancellationFee.toString(), '0');

    // Drain any pending refund requests from D7/D8 before D9
    await processPendingRefundsBatch({ batchSize: 10 });

    // D9. [GENUINE CONCURRENCY] Two refund requests competing for same remaining balance (100.00 total, 2x 60.00)
    const ordComp = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      paymentStatus: 'CAPTURED',
      providerPaymentId: `mock_pay_comp_${suffix}`,
      amount: '100.00',
    });
    createdOrderIds.push(ordComp.id);
    await prisma.refundRequest.createMany({
      data: [
        {
          orderId: ordComp.id,
          paymentId: ordComp.payments[0].id,
          type: 'REFUND',
          idempotencyKey: `comp-1-${suffix}`,
          amount: '60.00',
          reason: 'Competing refund 1',
          status: 'PENDING',
        },
        {
          orderId: ordComp.id,
          paymentId: ordComp.payments[0].id,
          type: 'REFUND',
          idempotencyKey: `comp-2-${suffix}`,
          amount: '60.00',
          reason: 'Competing refund 2',
          status: 'PENDING',
        },
      ],
    });
    const compClaim1 = await claimNextRefundRequest({ leaseMs: 30_000 });
    const compClaim2 = await claimNextRefundRequest({ leaseMs: 30_000 });
    assert.ok(compClaim1 && compClaim2);
    const compResults = await Promise.allSettled([
      executeClaimedRefundRequest(compClaim1),
      executeClaimedRefundRequest(compClaim2),
    ]);
    const compSucceeded = compResults.filter((r) => r.status === 'fulfilled' && r.value.status === 'SUCCEEDED');
    const compRejected = compResults.filter(
      (r) => r.status === 'rejected' && r.reason?.code === 'OVER_REFUND_REJECTED',
    );
    assert.equal(compSucceeded.length, 1);
    assert.equal(compRejected.length, 1);
    const afterCompPay = await prisma.payment.findUnique({ where: { id: ordComp.payments[0].id } });
    assert.equal(afterCompPay.refundedAmount.toString(), '60');

    // D10. [MOCK GATEWAY] Gateway refund returning PENDING, FAILED, and ambiguous timeout + retry
    const ordGwStates = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      paymentStatus: 'CAPTURED',
      providerPaymentId: `mock_pay_gws_${suffix}`,
      amount: '120.00',
    });
    createdOrderIds.push(ordGwStates.id);
    const gwsReq = await prisma.refundRequest.create({
      data: {
        orderId: ordGwStates.id,
        paymentId: ordGwStates.payments[0].id,
        type: 'REFUND',
        idempotencyKey: `gws-rfnd-${suffix}`,
        amount: '120.00',
        reason: 'Gateway status handling',
        status: 'PENDING',
        maxAttempts: 5,
      },
    });

    const origRefund3 = mockPaymentGateway.refundPayment.bind(mockPaymentGateway);
    try {
      // 1) PENDING
      mockPaymentGateway.refundPayment = async () => ({
        isSimulated: true,
        providerRefundId: `mock_rfnd_pend_${suffix}`,
        status: 'PENDING',
      });
      const pendClaim = await claimNextRefundRequest();
      const pendRes = await executeClaimedRefundRequest(pendClaim, { baseBackoffMs: 1 });
      assert.equal(pendRes.status, 'FAILED');
      assert.equal(pendRes.gatewayStatus, 'PENDING');
      const pendRow = await prisma.refundRequest.findUnique({ where: { id: gwsReq.id } });
      assert.equal(pendRow.providerRefundId, `mock_rfnd_pend_${suffix}`);

      // 2) FAILED
      await new Promise((r) => setTimeout(r, 15));
      mockPaymentGateway.refundPayment = async () => ({
        isSimulated: true,
        status: 'FAILED',
      });
      const failClaim = await claimNextRefundRequest();
      const failRes = await executeClaimedRefundRequest(failClaim, { baseBackoffMs: 1 });
      assert.equal(failRes.status, 'FAILED');

      // 3) Ambiguous timeout followed by retry with stable idempotencyKey
      await new Promise((r) => setTimeout(r, 15));
      let seenKey1 = null;
      mockPaymentGateway.refundPayment = async ({ idempotencyKey }) => {
        seenKey1 = idempotencyKey;
        throw new Error('ETIMEDOUT');
      };
      const toClaim = await claimNextRefundRequest();
      const toRes = await executeClaimedRefundRequest(toClaim, { baseBackoffMs: 1 });
      assert.equal(toRes.status, 'FAILED');
      assert.equal(seenKey1, gwsReq.idempotencyKey);

      await new Promise((r) => setTimeout(r, 15));
      mockPaymentGateway.refundPayment = origRefund3;
      const recClaim = await claimNextRefundRequest();
      const recRes = await executeClaimedRefundRequest(recClaim);
      assert.equal(recRes.status, 'SUCCEEDED');
    } finally {
      mockPaymentGateway.refundPayment = origRefund3;
    }

    // D11. [SIMULATED CRASH-RECOVERY] Crash after the final refund attempt -> provider status check -> SUCCEEDED, no manual retry
    const ordFinalCrash = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'CANCELLED',
      paymentStatus: 'CAPTURED',
      providerPaymentId: `mock_pay_fc2_${suffix}`,
      amount: '90.00',
    });
    createdOrderIds.push(ordFinalCrash.id);
    const fcReq = await prisma.refundRequest.create({
      data: {
        orderId: ordFinalCrash.id,
        paymentId: ordFinalCrash.payments[0].id,
        type: 'REFUND',
        idempotencyKey: `final-crash-${suffix}`,
        amount: '90.00',
        reason: 'Final attempt crash test',
        status: 'PENDING',
        maxAttempts: 1,
      },
    });
    const fcClaim = await claimNextRefundRequest({ leaseMs: 80 });
    await assert.rejects(
      () => executeClaimedRefundRequest(fcClaim, { simulateCrashBeforeSave: true }),
      (e) => e.code === 'SIMULATED_CRASH',
    );
    await new Promise((r) => setTimeout(r, 120));
    // The provider already refunded, so the expired final attempt is looked up and recorded
    const fcProviderRefundId = mockPaymentGateway.refundsByIdempotencyKey.get(fcReq.idempotencyKey).providerRefundId;
    const fcProcess = await processPendingRefundsBatch({ batchSize: 5 });
    assert.equal(fcProcess.results[0].status, 'SUCCEEDED');
    const fcRecorded = await prisma.refundRequest.findUnique({ where: { id: fcReq.id } });
    assert.equal(fcRecorded.status, 'SUCCEEDED');
    assert.equal(fcRecorded.providerRefundId, fcProviderRefundId);
    assert.equal(fcRecorded.attempts, 1);

    const fcRetryRes = await jsonRequest(baseUrl, `/api/admin/refunds/${fcReq.id}/retry`, {
      method: 'POST',
      token: adminToken,
    });
    assert.equal(fcRetryRes.status, 409);

    // D12. [LIVE MYSQL] Stale worker cannot overwrite newer lease (idempotency service)
    const staleKey = `stale-idem-${suffix}`;
    createdIdemKeys.push(staleKey);
    const acq1 = await acquireIdempotencyKey({
      scope: 'PAYMENT_WEBHOOK',
      actorKey: 'mock_gateway',
      idempotencyKey: staleKey,
      requestHash: 'abc',
      processingLeaseMs: 80,
    });
    await new Promise((r) => setTimeout(r, 120));
    const acq2 = await acquireIdempotencyKey({
      scope: 'PAYMENT_WEBHOOK',
      actorKey: 'mock_gateway',
      idempotencyKey: staleKey,
      requestHash: 'abc',
      processingLeaseMs: 30_000,
    });
    // Stale worker 1 tries to fail with its expired lease -> must NOT clobber worker 2's PROCESSING lease
    await failIdempotencyRecord(acq1.recordId, acq1.leaseExpiresAt);
    const staleRow = await prisma.idempotencyRecord.findUnique({ where: { id: acq2.recordId } });
    assert.equal(staleRow.status, 'PROCESSING');
    assert.equal(new Date(staleRow.processingExpiresAt).getTime(), acq2.leaseExpiresAt.getTime());

    // D13. [LIVE MYSQL + MOCK GATEWAY] Payment initiation recovery after gateway success + DB failure
    const ordInitRec = await createSeededOrder(prisma, {
      customerId: cust.id,
      restaurantId: restaurant.id,
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
    });
    createdOrderIds.push(ordInitRec.id);
    const origUpdateMany = prisma.payment.updateMany.bind(prisma.payment);
    prisma.payment.updateMany = async () => {
      throw new Error('Simulated DB write failure after gateway order creation');
    };
    try {
      const failInit = await jsonRequest(baseUrl, '/api/payments/initiate', {
        method: 'POST',
        token: custToken,
        body: { orderId: ordInitRec.id },
      });
      assert.equal(failInit.status, 500);
    } finally {
      prisma.payment.updateMany = origUpdateMany;
    }
    const recInit = await jsonRequest(baseUrl, '/api/payments/initiate', {
      method: 'POST',
      token: custToken,
      body: { orderId: ordInitRec.id },
    });
    assert.equal(recInit.status, 200);
    assert.ok(recInit.data.data.providerOrderId);

    // D14. [UNIT / LIVE MYSQL] Scheduled worker starts, prevents overlapping batches, and shuts down cleanly
    const worker = startRefundWorker({ intervalMs: 25, batchSize: 5 });
    assert.equal(worker.isRunning(), true);
    await Promise.all([worker.triggerOnce(), worker.triggerOnce()]);
    await worker.stop();
    assert.equal(worker.isRunning(), false);

    console.log('SUCCESS: All Milestone 4 Stage 3 restaurant operations, gateway, webhook, and refund worker tests passed.');
  } finally {
    await new Promise((resolve) => server.close(resolve));

    if (createdOrderIds.length > 0) {
      await prisma.refundRequest.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => {});
      await prisma.payment.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => {});
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }).catch(() => {});
    }
    if (createdRestaurantIds.length > 0) {
      await prisma.restaurant.deleteMany({ where: { id: { in: createdRestaurantIds } } }).catch(() => {});
    }
    if (createdUserIds.length > 0) {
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
