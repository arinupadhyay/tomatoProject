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
import { MenuCategory, MenuItem, RestaurantCatalog } from '../src/models/index.js';
import { createSession, revokeUserSession } from '../src/services/session.service.js';
import { renewIdempotencyLease } from '../src/services/idempotency.service.js';
import { createOrder } from '../src/services/order.service.js';
import { signAccessToken } from '../src/utils/jwt.js';
import {
  ORDER_PRICING_CONFIG,
  computeDeliveryFeePaise,
  computeDistanceMeters,
  computeOrderTotalsPaise,
  validateCoordinates,
} from '../src/utils/orderPricing.js';
import { decimalToPaise } from '../src/utils/money.js';

if (!env.jwtAccessSecret) {
  env.jwtAccessSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.jwtRefreshSecret) {
  env.jwtRefreshSecret = crypto.randomBytes(32).toString('hex');
}

function makeObjectId() {
  return new mongoose.Types.ObjectId().toString();
}

async function jsonRequest(baseUrl, path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function runUnitTests() {
  console.log('1. [UNIT] Testing integer-paise order totals & fee calculations...');

  const totals = computeOrderTotalsPaise({
    lineItems: [
      { unitPricePaise: 25000, unitDiscountPaise: 2500, quantity: 2 }, // net 45000
      { unitPricePaise: 10000, unitDiscountPaise: 0, quantity: 1 }, // net 10000
    ],
    distanceMeters: 2500, // <= 3km -> base 2500
  });

  assert.equal(totals.subtotalAmountPaise, 60000);
  assert.equal(totals.discountAmountPaise, 5000);
  assert.equal(totals.netSubtotalPaise, 55000);
  assert.equal(totals.deliveryFeePaise, ORDER_PRICING_CONFIG.baseDeliveryFeePaise);
  assert.equal(totals.platformFeePaise, ORDER_PRICING_CONFIG.platformFeePaise);
  assert.equal(totals.taxAmountPaise, 2750); // 5% of 55000
  assert.equal(totals.totalAmountPaise, 55000 + 2500 + 500 + 2750);

  // Far distance (> 3km): 4.2 km -> +2 km * 500 = 3500 paise
  const farTotals = computeOrderTotalsPaise({
    lineItems: [{ unitPricePaise: 10000, unitDiscountPaise: 0, quantity: 1 }],
    distanceMeters: 4200,
  });
  assert.equal(farTotals.deliveryFeePaise, 3500);

  // Coordinate validation & max distance checks
  assert.throws(() => validateCoordinates(null, 77.5), (e) => e.code === 'MISSING_COORDINATES');
  assert.throws(() => validateCoordinates(12.9, undefined), (e) => e.code === 'MISSING_COORDINATES');
  assert.throws(() => validateCoordinates('', 77.5), (e) => e.code === 'MISSING_COORDINATES');
  assert.throws(() => validateCoordinates(Number.NaN, 77.5), (e) => e.code === 'INVALID_COORDINATES');
  assert.throws(() => validateCoordinates(12.9, Number.POSITIVE_INFINITY), (e) => e.code === 'INVALID_COORDINATES');
  assert.throws(() => validateCoordinates(91, 77.5), (e) => e.code === 'INVALID_COORDINATES');
  assert.throws(() => validateCoordinates(-91, 77.5), (e) => e.code === 'INVALID_COORDINATES');
  assert.throws(() => validateCoordinates(12.9, 181), (e) => e.code === 'INVALID_COORDINATES');
  assert.throws(() => validateCoordinates(12.9, -181), (e) => e.code === 'INVALID_COORDINATES');
  assert.throws(() => computeDistanceMeters('abc', 77.5, 12.9, 77.6), (e) => e.code === 'INVALID_COORDINATES');
  assert.throws(() => computeDeliveryFeePaise(Number.NaN), (e) => e.code === 'INVALID_COORDINATES');
  assert.throws(
    () => computeDeliveryFeePaise(ORDER_PRICING_CONFIG.maxDeliveryDistanceMeters + 1),
    (e) => e.code === 'DELIVERY_OUT_OF_RANGE',
  );
}

async function runIntegrationTests() {
  console.log('2. [HYBRID - LIVE MYSQL/REDIS + MOCKED MONGOOSE] Running Orders Stage 2 integration tests...');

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
  const createdIdempotencyKeys = [];
  const createdSessions = [];

  async function issueToken(userId, activeRole, roles) {
    const { sessionId } = await createSession({
      userId,
      initialJti: crypto.randomUUID(),
      activeRole,
      ttlSeconds: 3600,
      deviceInfo: 'test-orders-stage2',
      ip: '127.0.0.1',
    });
    createdSessions.push({ familyId: sessionId, userId });
    return signAccessToken({ userId, roles, activeRole, sessionId }).token;
  }

  // Stub Mongoose models in-memory (same pattern as Stage 3 & Stage 4)
  const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origCatFindOne = RestaurantCatalog.findOne;
  const origMenuCatFind = MenuCategory.find;
  const origMenuItemFind = MenuItem.find;

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Seed users
    const [cust1, cust2, owner, admin, staffUser, menuEditorUser, riderUser] = await Promise.all([
      prisma.user.create({
        data: {
          email: `o2_cust1_${suffix}@example.com`,
          phone: `+191${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Order Customer 1',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'CUSTOMER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o2_cust2_${suffix}@example.com`,
          phone: `+192${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Order Customer 2',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'CUSTOMER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o2_owner_${suffix}@example.com`,
          phone: `+193${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Order Owner',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'RESTAURANT_OWNER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o2_admin_${suffix}@example.com`,
          phone: `+194${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Order Admin',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'ADMIN' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o2_staff_${suffix}@example.com`,
          phone: `+195${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Order Staff',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'CUSTOMER' }, { role: 'RESTAURANT_OWNER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o2_menued_${suffix}@example.com`,
          phone: `+196${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Order Menu Editor',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'RESTAURANT_OWNER' }] },
        },
      }),
      prisma.user.create({
        data: {
          email: `o2_rider_${suffix}@example.com`,
          phone: `+197${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: 'Order Rider',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
          roles: { create: [{ role: 'RIDER' }] },
        },
      }),
    ]);
    createdUserIds.push(
      cust1.id,
      cust2.id,
      owner.id,
      admin.id,
      staffUser.id,
      menuEditorUser.id,
      riderUser.id,
    );

    const cust1Token = await issueToken(cust1.id, 'CUSTOMER', ['CUSTOMER']);
    const cust2Token = await issueToken(cust2.id, 'CUSTOMER', ['CUSTOMER']);
    const ownerToken = await issueToken(owner.id, 'RESTAURANT_OWNER', ['RESTAURANT_OWNER']);
    const adminToken = await issueToken(admin.id, 'ADMIN', ['ADMIN']);
    const staffToken = await issueToken(staffUser.id, 'RESTAURANT_OWNER', ['CUSTOMER', 'RESTAURANT_OWNER']);
    const menuEditorToken = await issueToken(menuEditorUser.id, 'RESTAURANT_OWNER', ['RESTAURANT_OWNER']);
    const riderToken = await issueToken(riderUser.id, 'RIDER', ['RIDER']);

    // Addresses (addrFar is > 15 km away from openRest)
    const [addr1, addr2, addrFar] = await Promise.all([
      prisma.customerAddress.create({
        data: {
          userId: cust1.id,
          label: 'Home',
          recipientName: 'Order Customer 1',
          phone: cust1.phone,
          addressLine1: '10 MG Road',
          city: 'Bengaluru',
          state: 'KA',
          postalCode: '560001',
          latitude: 12.975,
          longitude: 77.605,
          isDefault: true,
        },
      }),
      prisma.customerAddress.create({
        data: {
          userId: cust2.id,
          label: 'Work',
          addressLine1: '22 Indiranagar',
          city: 'Bengaluru',
          state: 'KA',
          postalCode: '560038',
          latitude: 12.978,
          longitude: 77.64,
        },
      }),
      prisma.customerAddress.create({
        data: {
          userId: cust1.id,
          label: 'Far Away',
          addressLine1: '999 Airport Road',
          city: 'Bengaluru',
          state: 'KA',
          postalCode: '560300',
          latitude: 13.1986,
          longitude: 77.7066,
        },
      }),
    ]);

    // Restaurants
    const [openRest, closedRest] = await Promise.all([
      prisma.restaurant.create({
        data: {
          ownerId: owner.id,
          name: `Stage2 Open Rest ${suffix}`,
          slug: `s2-open-${suffix}`,
          addressLine: '1 MG Road',
          city: 'Bengaluru',
          latitude: 12.9716,
          longitude: 77.5946,
          verificationStatus: 'APPROVED',
          isActive: true,
          isOpen: true,
          catalogSyncStatus: 'SYNCED',
        },
      }),
      prisma.restaurant.create({
        data: {
          ownerId: owner.id,
          name: `Stage2 Closed Rest ${suffix}`,
          slug: `s2-closed-${suffix}`,
          addressLine: '2 MG Road',
          city: 'Bengaluru',
          latitude: 12.9716,
          longitude: 77.5946,
          verificationStatus: 'APPROVED',
          isActive: true,
          isOpen: false,
          catalogSyncStatus: 'SYNCED',
        },
      }),
    ]);
    createdRestaurantIds.push(openRest.id, closedRest.id);

    await prisma.restaurantStaff.createMany({
      data: [
        {
          restaurantId: openRest.id,
          userId: staffUser.id,
          staffRole: 'ORDER_OPERATOR',
          isActive: true,
        },
        {
          restaurantId: openRest.id,
          userId: menuEditorUser.id,
          staffRole: 'MENU_EDITOR',
          isActive: true,
        },
        // Even if a RIDER also has an active RestaurantStaff row, RIDER activeRole must be 403
        {
          restaurantId: openRest.id,
          userId: riderUser.id,
          staffRole: 'ORDER_OPERATOR',
          isActive: true,
        },
      ],
    });

    // Mock MongoDB catalog, categories, and items
    const catActiveId = makeObjectId();
    const catInactiveId = makeObjectId();
    const itemPizzaId = makeObjectId();
    const itemUnavailableId = makeObjectId();
    const itemInactiveCatId = makeObjectId();

    const fakeCategories = [
      { _id: catActiveId, restaurantId: openRest.id, isActive: true, isDeleted: false },
      { _id: catInactiveId, restaurantId: openRest.id, isActive: false, isDeleted: false },
    ];

    const fakeItems = [
      {
        _id: itemPizzaId,
        restaurantId: openRest.id,
        categoryId: catActiveId,
        name: 'Margherita Pizza',
        basePricePaise: 20000,
        discount: { type: 'PERCENT', value: 10, isActive: true },
        variants: [
          { variantId: 'regular', name: 'Regular', priceDeltaPaise: 0, isDefault: true, isAvailable: true },
          { variantId: 'large', name: 'Large', priceDeltaPaise: 10000, isDefault: false, isAvailable: true },
        ],
        customizationGroups: [
          {
            groupId: 'toppings',
            name: 'Extra Toppings',
            isRequired: false,
            minSelect: 0,
            maxSelect: 2,
            options: [
              { optionId: 'cheese', name: 'Extra Cheese', priceDeltaPaise: 5000, isAvailable: true },
              { optionId: 'olives', name: 'Olives', priceDeltaPaise: 3000, isAvailable: true },
            ],
          },
        ],
        isAvailable: true,
        isDeleted: false,
      },
      {
        _id: itemUnavailableId,
        restaurantId: openRest.id,
        categoryId: catActiveId,
        name: 'Sold Out Pasta',
        basePricePaise: 18000,
        discount: { type: 'NONE', value: 0, isActive: false },
        variants: [],
        customizationGroups: [],
        isAvailable: false,
        isDeleted: false,
      },
      {
        _id: itemInactiveCatId,
        restaurantId: openRest.id,
        categoryId: catInactiveId,
        name: 'Hidden Category Dessert',
        basePricePaise: 12000,
        discount: { type: 'NONE', value: 0, isActive: false },
        variants: [],
        customizationGroups: [],
        isAvailable: true,
        isDeleted: false,
      },
    ];

    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
    RestaurantCatalog.findOne = (filter) => ({
      lean: async () => ({
        restaurantId: filter.restaurantId,
        operatingHours: [],
      }),
    });
    MenuCategory.find = (filter) => {
      const ids = filter._id?.$in || [];
      const matched = fakeCategories.filter(
        (c) =>
          ids.includes(c._id) &&
          c.restaurantId === filter.restaurantId &&
          c.isDeleted === false &&
          c.isActive === true,
      );
      return {
        select: () => ({ lean: async () => matched }),
        lean: async () => matched,
      };
    };
    MenuItem.find = (filter) => {
      const ids = filter._id?.$in || [];
      const matched = fakeItems.filter(
        (m) =>
          ids.includes(m._id) &&
          m.restaurantId === filter.restaurantId &&
          m.isDeleted === false,
      );
      return {
        lean: async () => matched,
      };
    };

    // 2a. Quote calculations, tampering & validation
    console.log('   2a. Quote calculations, invalid inputs & tampering...');
    const quoteRes = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [
          {
            menuItemId: itemPizzaId,
            variantId: 'large',
            selectedOptionIds: ['cheese'],
            quantity: 2,
          },
        ],
        // Tampered client values must be ignored
        totalAmount: 1,
        unitPrice: 1,
        deliveryFee: 0,
        discountAmount: 99999,
      },
    });
    assert.equal(quoteRes.status, 200, JSON.stringify(quoteRes.data));
    const q = quoteRes.data.data.quote;
    assert.equal(q.isReservation, false);
    // unitGross = 20000 + 10000 + 5000 = 35000; 10% discount = 3500; unitFinal = 31500; x2 = 63000
    assert.equal(q.breakdown.subtotalAmountPaise, 70000);
    assert.equal(q.breakdown.discountAmountPaise, 7000);
    assert.equal(q.breakdown.netSubtotalPaise, 63000);
    assert.equal(q.breakdown.deliveryFeePaise, 2500);
    assert.equal(q.breakdown.platformFeePaise, 500);
    assert.equal(q.breakdown.taxAmountPaise, 3150);
    assert.equal(q.breakdown.totalAmountPaise, 69150);
    assert.equal(q.breakdown.totalAmount, '691.50');

    // Non-CUSTOMER role cannot quote
    const ownerQuote = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: ownerToken,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemPizzaId, quantity: 1 }],
      },
    });
    assert.equal(ownerQuote.status, 403);

    // Closed restaurant -> 409 RESTAURANT_UNAVAILABLE
    const closedQuote = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: closedRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemPizzaId, quantity: 1 }],
      },
    });
    assert.equal(closedQuote.status, 409);

    // Unavailable item -> 409 MENU_ITEM_UNAVAILABLE
    const unavailItemQuote = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemUnavailableId, quantity: 1 }],
      },
    });
    assert.equal(unavailItemQuote.status, 409);

    // Inactive category item -> 409 MENU_ITEM_UNAVAILABLE
    const inactiveCatQuote = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemInactiveCatId, quantity: 1 }],
      },
    });
    assert.equal(inactiveCatQuote.status, 409);

    // Invalid cart input (quantity 0) -> 400
    const badCart = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemPizzaId, quantity: 0 }],
      },
    });
    assert.equal(badCart.status, 400);

    // Unknown variant -> 400
    const unknownVarQuote = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemPizzaId, variantId: 'nonexistent', quantity: 1 }],
      },
    });
    assert.equal(unknownVarQuote.status, 400);

    // Duplicate customization option -> 400
    const dupOptQuote = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemPizzaId, selectedOptionIds: ['cheese', 'cheese'], quantity: 1 }],
      },
    });
    assert.equal(dupOptQuote.status, 400);

    // Delivery address beyond max distance (15 km) -> 409 DELIVERY_OUT_OF_RANGE
    const farQuote = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addrFar.id,
        items: [{ menuItemId: itemPizzaId, quantity: 1 }],
      },
    });
    assert.equal(farQuote.status, 409);
    assert.equal(farQuote.data.code, 'DELIVERY_OUT_OF_RANGE');

    // MongoDB disconnected -> quote & order creation fail closed with 503 MONGODB_UNAVAILABLE
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 0 });
    const mongoDownQuote = await jsonRequest(baseUrl, '/api/orders/quote', {
      method: 'POST',
      token: cust1Token,
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemPizzaId, quantity: 1 }],
      },
    });
    assert.equal(mongoDownQuote.status, 503);
    assert.equal(mongoDownQuote.data.code, 'MONGODB_UNAVAILABLE');

    const mongoDownCreate = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': `mongo-down-${suffix}` },
      body: {
        restaurantId: openRest.id,
        deliveryAddressId: addr1.id,
        items: [{ menuItemId: itemPizzaId, quantity: 1 }],
        paymentMethod: 'UPI',
      },
    });
    assert.equal(mongoDownCreate.status, 503);
    assert.equal(mongoDownCreate.data.code, 'MONGODB_UNAVAILABLE');
    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });

    // 2b. Order creation, tampering, idempotency replay & mismatch, concurrent duplicate
    console.log('   2b. Checkout, tampering, idempotency replay/mismatch & concurrent duplicate...');
    const orderPayload = {
      restaurantId: openRest.id,
      deliveryAddressId: addr1.id,
      items: [
        {
          menuItemId: itemPizzaId,
          variantId: 'large',
          selectedOptionIds: ['cheese'],
          quantity: 2,
        },
      ],
      paymentMethod: 'UPI',
      notes: 'Ring bell',
      totalAmount: 1, // tampered
    };

    // Missing Idempotency-Key -> 400
    const noKeyRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      body: orderPayload,
    });
    assert.equal(noKeyRes.status, 400);

    const idemKey1 = `ord-upi-${suffix}`;
    createdIdempotencyKeys.push(idemKey1);

    const createRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemKey1 },
      body: orderPayload,
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.data.replayed, false);
    const upiOrder = createRes.data.data.order;
    createdOrderIds.push(upiOrder.id);
    assert.equal(upiOrder.totalAmount, '691.50');
    assert.equal(upiOrder.status, 'PENDING_PAYMENT');
    assert.equal(upiOrder.items[0].variantName, 'Large');
    assert.equal(upiOrder.payments[0].providerPaymentId, undefined);
    assert.equal(upiOrder.payments[0].providerOrderId, undefined);

    // Replay with matching payload
    const replayRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemKey1 },
      body: orderPayload,
    });
    assert.equal(replayRes.status, 201);
    assert.equal(replayRes.data.replayed, true);
    assert.equal(replayRes.data.data.order.id, upiOrder.id);

    // Mismatching payload -> 409
    const mismatchRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemKey1 },
      body: { ...orderPayload, notes: 'Different notes' },
    });
    assert.equal(mismatchRes.status, 409);
    assert.equal(mismatchRes.data.code, 'IDEMPOTENCY_KEY_MISMATCH');

    // Concurrent duplicate order creation -> 1 succeeds (201), 1 conflicts (409)
    const idemConcurrent = `ord-conc-${suffix}`;
    createdIdempotencyKeys.push(idemConcurrent);
    const concPayload = {
      restaurantId: openRest.id,
      deliveryAddressId: addr1.id,
      items: [{ menuItemId: itemPizzaId, variantId: 'regular', quantity: 1 }],
      paymentMethod: 'CARD',
    };
    const [r1, r2] = await Promise.all([
      jsonRequest(baseUrl, '/api/orders', {
        method: 'POST',
        token: cust1Token,
        headers: { 'Idempotency-Key': idemConcurrent },
        body: concPayload,
      }),
      jsonRequest(baseUrl, '/api/orders', {
        method: 'POST',
        token: cust1Token,
        headers: { 'Idempotency-Key': idemConcurrent },
        body: concPayload,
      }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409]);
    const winnerOrder = r1.status === 201 ? r1.data.data.order : r2.data.data.order;
    createdOrderIds.push(winnerOrder.id);

    // Transaction rollback verification: failed order creation leaves 0 partial orders
    const idemRollback = `ord-rb-${suffix}`;
    createdIdempotencyKeys.push(idemRollback);
    const countBeforeRb = await prisma.order.count({ where: { customerId: cust1.id } });
    // Force an error mid-transaction after order creation by failing tx.payment.create
    const origTransaction = prisma.$transaction.bind(prisma);
    prisma.$transaction = async (fn, opts) =>
      origTransaction(async (tx) => {
        tx.payment.create = async () => {
          throw new Error('Simulated payment write failure');
        };
        return fn(tx);
      }, opts);
    try {
      const rbRes = await jsonRequest(baseUrl, '/api/orders', {
        method: 'POST',
        token: cust1Token,
        headers: { 'Idempotency-Key': idemRollback },
        body: concPayload,
      });
      assert.equal(rbRes.status, 500);
    } finally {
      prisma.$transaction = origTransaction;
    }
    const countAfterRb = await prisma.order.count({ where: { customerId: cust1.id } });
    assert.equal(countAfterRb, countBeforeRb, 'Rollback must leave zero partial orders');

    // Retry with same key after rollback -> succeeds cleanly
    const retryAfterRb = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemRollback },
      body: concPayload,
    });
    assert.equal(retryAfterRb.status, 201);
    createdOrderIds.push(retryAfterRb.data.data.order.id);

    // Idempotency lease heartbeat test: checkout lasting 750ms (> 300ms lease) must NOT be taken over
    const idemLease = `ord-lease-${suffix}`;
    createdIdempotencyKeys.push(idemLease);
    const origFind = MenuItem.find;
    MenuItem.find = (filter) => {
      const base = origFind(filter);
      return {
        lean: async () => {
          await new Promise((r) => setTimeout(r, 750));
          return base.lean();
        },
      };
    };
    try {
      const firstCheckoutPromise = createOrder({
        customerId: cust1.id,
        idempotencyKey: idemLease,
        ...concPayload,
        processingLeaseMs: 300,
      });

      // Wait 450ms (past the original 300ms lease) — heartbeat should have renewed the lease!
      await new Promise((r) => setTimeout(r, 450));

      await assert.rejects(
        () =>
          createOrder({
            customerId: cust1.id,
            idempotencyKey: idemLease,
            ...concPayload,
            processingLeaseMs: 300,
          }),
        (err) => err.code === 'REQUEST_IN_PROGRESS' && err.statusCode === 409,
      );

      const firstResult = await firstCheckoutPromise;
      assert.equal(firstResult.statusCode, 201);
      createdOrderIds.push(firstResult.data.order.id);

      // Stale renewal attempt after completion must fail
      const staleRenew = await renewIdempotencyLease(
        firstResult.data.order.id,
        new Date(Date.now() - 1000),
        300,
      );
      assert.equal(staleRenew.renewed, false);
    } finally {
      MenuItem.find = origFind;
    }

    // 2c. Customer ownership isolation, ADMIN & staff access
    console.log('   2c. Order reads & ownership isolation...');
    const cust1List = await jsonRequest(baseUrl, '/api/orders?page=1&limit=10', {
      token: cust1Token,
    });
    assert.equal(cust1List.status, 200);
    assert.equal(cust1List.data.data.orders.length >= 3, true);

    const cust2List = await jsonRequest(baseUrl, '/api/orders?page=1&limit=10', {
      token: cust2Token,
    });
    assert.equal(cust2List.status, 200);
    assert.equal(cust2List.data.data.orders.length, 0);

    const cust2ReadCust1 = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}`, {
      token: cust2Token,
    });
    assert.equal(cust2ReadCust1.status, 403);

    const staffRead = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}`, {
      token: staffToken,
    });
    assert.equal(staffRead.status, 200);

    const adminRead = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}`, {
      token: adminToken,
    });
    assert.equal(adminRead.status, 200);

    // MENU_EDITOR cannot list, read, or cancel orders
    const menuEdList = await jsonRequest(
      baseUrl,
      `/api/orders?restaurantId=${openRest.id}`,
      { token: menuEditorToken },
    );
    assert.equal(menuEdList.status, 403);
    const menuEdRead = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}`, {
      token: menuEditorToken,
    });
    assert.equal(menuEdRead.status, 403);
    const menuEdCancel = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}/cancel`, {
      method: 'POST',
      token: menuEditorToken,
      body: { reason: 'Menu editor attempt' },
    });
    assert.equal(menuEdCancel.status, 403);

    // RIDER (even with RestaurantStaff record) gets 403 on list, read, and cancel
    const riderList = await jsonRequest(
      baseUrl,
      `/api/orders?restaurantId=${openRest.id}`,
      { token: riderToken },
    );
    assert.equal(riderList.status, 403);
    const riderRead = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}`, {
      token: riderToken,
    });
    assert.equal(riderRead.status, 403);
    const riderCancel = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}/cancel`, {
      method: 'POST',
      token: riderToken,
      body: { reason: 'Rider attempt' },
    });
    assert.equal(riderCancel.status, 403);

    // Another customer cannot cancel cust1's order
    const cust2CancelCust1 = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}/cancel`, {
      method: 'POST',
      token: cust2Token,
      body: { reason: 'Not my order' },
    });
    assert.equal(cust2CancelCust1.status, 403);

    // 2d. Cancellation policies: COD, pre-prep, post-prep, delivery blocked, ADMIN override, AUTHORIZED void, CAPTURED refund, race
    console.log('   2d. Cancellation policies, refund/void requests & race conditions...');

    // COD order -> CONFIRMED immediately, cancel creates 0 RefundRequests
    const idemCod = `ord-cod-${suffix}`;
    createdIdempotencyKeys.push(idemCod);
    const codRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemCod },
      body: { ...concPayload, paymentMethod: 'CASH_ON_DELIVERY' },
    });
    assert.equal(codRes.status, 201);
    const codOrder = codRes.data.data.order;
    createdOrderIds.push(codOrder.id);
    assert.equal(codOrder.status, 'CONFIRMED');

    const codCancel = await jsonRequest(baseUrl, `/api/orders/${codOrder.id}/cancel`, {
      method: 'POST',
      token: cust1Token,
      body: { reason: 'Changed my mind' },
    });
    assert.equal(codCancel.status, 200);
    assert.equal(codCancel.data.data.order.status, 'CANCELLED');
    assert.equal(codCancel.data.data.order.cancellationFee, '0.00');
    assert.equal(codCancel.data.data.refundRequest, null);
    const codRefundCount = await prisma.refundRequest.count({ where: { orderId: codOrder.id } });
    assert.equal(codRefundCount, 0);

    // CAPTURED payment + PREPARING -> applies post-prep fee (50.00) and creates REFUND request
    await prisma.order.update({
      where: { id: winnerOrder.id },
      data: { status: 'PREPARING', preparingAt: new Date() },
    });
    await prisma.payment.updateMany({
      where: { orderId: winnerOrder.id },
      data: { status: 'CAPTURED', paidAt: new Date() },
    });

    // Customer cannot override cancellationFeePaise
    const feeOverrideDenied = await jsonRequest(baseUrl, `/api/orders/${winnerOrder.id}/cancel`, {
      method: 'POST',
      token: cust1Token,
      body: { reason: 'Try override', cancellationFeePaise: 0 },
    });
    assert.equal(feeOverrideDenied.status, 403);

    const postPrepCancel = await jsonRequest(baseUrl, `/api/orders/${winnerOrder.id}/cancel`, {
      method: 'POST',
      token: cust1Token,
      body: { reason: 'Taking too long' },
    });
    assert.equal(postPrepCancel.status, 200);
    assert.equal(postPrepCancel.data.data.order.cancellationFee, '50.00');
    assert.equal(postPrepCancel.data.data.refundRequest.type, 'REFUND');
    assert.equal(postPrepCancel.data.data.refundRequest.status, 'PENDING');
    const expectedRefundPaise = decimalToPaise(winnerOrder.totalAmount) - 5000;
    assert.equal(decimalToPaise(postPrepCancel.data.data.refundRequest.amount), expectedRefundPaise);

    // AUTHORIZED (uncaptured) payment -> creates VOID_RELEASE request
    const authOrder = retryAfterRb.data.data.order;
    await prisma.order.update({
      where: { id: authOrder.id },
      data: { status: 'CONFIRMED', confirmedAt: new Date() },
    });
    await prisma.payment.updateMany({
      where: { orderId: authOrder.id },
      data: { status: 'AUTHORIZED' },
    });
    const authCancel = await jsonRequest(baseUrl, `/api/orders/${authOrder.id}/cancel`, {
      method: 'POST',
      token: cust1Token,
      body: { reason: 'Void auth' },
    });
    assert.equal(authCancel.status, 200);
    assert.equal(authCancel.data.data.refundRequest.type, 'VOID_RELEASE');
    assert.equal(authCancel.data.data.refundRequest.amount, authOrder.totalAmount);

    // During delivery -> customer cannot cancel; ADMIN can cancel with fee override capped at totalAmount
    const idemAdmin = `ord-adm-${suffix}`;
    createdIdempotencyKeys.push(idemAdmin);
    const admOrdRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemAdmin },
      body: concPayload,
    });
    assert.equal(admOrdRes.status, 201);
    const admOrder = admOrdRes.data.data.order;
    createdOrderIds.push(admOrder.id);

    await prisma.order.update({
      where: { id: admOrder.id },
      data: { status: 'OUT_FOR_DELIVERY' },
    });
    const custDeliveryCancel = await jsonRequest(baseUrl, `/api/orders/${admOrder.id}/cancel`, {
      method: 'POST',
      token: cust1Token,
      body: { reason: 'Too late' },
    });
    assert.equal(custDeliveryCancel.status, 409);
    assert.equal(custDeliveryCancel.data.code, 'CANCELLATION_NOT_ALLOWED');

    // ADMIN can cancel eligible nonterminal order (e.g. RIDER_ASSIGNED -> CANCELLED) with fee override
    await prisma.order.update({
      where: { id: admOrder.id },
      data: { status: 'RIDER_ASSIGNED' },
    });
    const admCancel = await jsonRequest(baseUrl, `/api/orders/${admOrder.id}/cancel`, {
      method: 'POST',
      token: adminToken,
      body: { reason: 'Admin override', cancellationFeePaise: 999_999_999 },
    });
    assert.equal(admCancel.status, 200);
    assert.equal(admCancel.data.data.order.status, 'CANCELLED');
    assert.equal(admCancel.data.data.order.cancellationFee, admOrder.totalAmount);

    // PENDING online payment cancellation -> 0 RefundRequests; duplicate cancel -> 409
    const pendCancel = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}/cancel`, {
      method: 'POST',
      token: cust1Token,
      body: { reason: 'Cancel before paying' },
    });
    assert.equal(pendCancel.status, 200);
    assert.equal(pendCancel.data.data.refundRequest, null);
    assert.equal(await prisma.refundRequest.count({ where: { orderId: upiOrder.id } }), 0);

    const dupPendCancel = await jsonRequest(baseUrl, `/api/orders/${upiOrder.id}/cancel`, {
      method: 'POST',
      token: cust1Token,
      body: { reason: 'Duplicate cancel' },
    });
    assert.equal(dupPendCancel.status, 409);
    assert.equal(dupPendCancel.data.code, 'ORDER_ALREADY_TERMINAL');

    // PARTIALLY_REFUNDED payment cancellation -> refunds remaining captured balance minus fee
    const idemPartial = `ord-part-${suffix}`;
    createdIdempotencyKeys.push(idemPartial);
    const partRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemPartial },
      body: orderPayload, // total = 691.50 (69150 paise)
    });
    assert.equal(partRes.status, 201);
    const partOrder = partRes.data.data.order;
    createdOrderIds.push(partOrder.id);
    await prisma.order.update({
      where: { id: partOrder.id },
      data: { status: 'PREPARING', preparingAt: new Date() },
    });
    await prisma.payment.updateMany({
      where: { orderId: partOrder.id },
      data: { status: 'PARTIALLY_REFUNDED', refundedAmount: '100.00', paidAt: new Date() },
    });
    const partCancel = await jsonRequest(baseUrl, `/api/orders/${partOrder.id}/cancel`, {
      method: 'POST',
      token: cust1Token,
      body: { reason: 'Partial refund cancel' },
    });
    assert.equal(partCancel.status, 200);
    assert.equal(partCancel.data.data.order.cancellationFee, '50.00');
    assert.equal(partCancel.data.data.refundRequest.type, 'REFUND');
    // 691.50 - 100.00 (already refunded) - 50.00 (fee) = 541.50
    assert.equal(partCancel.data.data.refundRequest.amount, '541.50');

    // Restaurant-initiated cancellation during PREPARING -> 0.00 customer cancellation fee
    const idemRestCancel = `ord-rc-${suffix}`;
    createdIdempotencyKeys.push(idemRestCancel);
    const rcRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemRestCancel },
      body: concPayload,
    });
    assert.equal(rcRes.status, 201);
    const rcOrder = rcRes.data.data.order;
    createdOrderIds.push(rcOrder.id);
    await prisma.order.update({ where: { id: rcOrder.id }, data: { status: 'PREPARING' } });
    await prisma.payment.updateMany({
      where: { orderId: rcOrder.id },
      data: { status: 'CAPTURED', paidAt: new Date() },
    });
    const rcCancel = await jsonRequest(baseUrl, `/api/orders/${rcOrder.id}/cancel`, {
      method: 'POST',
      token: ownerToken,
      body: { reason: 'Out of stock' },
    });
    assert.equal(rcCancel.status, 200);
    assert.equal(rcCancel.data.data.order.cancellationFee, '0.00');
    assert.equal(rcCancel.data.data.refundRequest.amount, rcOrder.totalAmount);

    // ADMIN in-transit intervention: PICKED_UP -> FAILED (0.00 fee) and OUT_FOR_DELIVERY -> FAILED (override)
    const idemPicked = `ord-pick-${suffix}`;
    const idemOut = `ord-out-${suffix}`;
    createdIdempotencyKeys.push(idemPicked, idemOut);
    const [pickRes, outRes] = await Promise.all([
      jsonRequest(baseUrl, '/api/orders', {
        method: 'POST',
        token: cust1Token,
        headers: { 'Idempotency-Key': idemPicked },
        body: concPayload,
      }),
      jsonRequest(baseUrl, '/api/orders', {
        method: 'POST',
        token: cust1Token,
        headers: { 'Idempotency-Key': idemOut },
        body: concPayload,
      }),
    ]);
    assert.equal(pickRes.status, 201);
    assert.equal(outRes.status, 201);
    const pickedOrder = pickRes.data.data.order;
    const outOrder = outRes.data.data.order;
    createdOrderIds.push(pickedOrder.id, outOrder.id);

    await prisma.order.update({ where: { id: pickedOrder.id }, data: { status: 'PICKED_UP' } });
    await prisma.order.update({ where: { id: outOrder.id }, data: { status: 'OUT_FOR_DELIVERY' } });

    const admPickedCancel = await jsonRequest(baseUrl, `/api/orders/${pickedOrder.id}/cancel`, {
      method: 'POST',
      token: adminToken,
      body: { reason: 'Rider accident' },
    });
    assert.equal(admPickedCancel.status, 200);
    assert.equal(admPickedCancel.data.data.order.status, 'FAILED');
    assert.equal(admPickedCancel.data.data.order.cancellationFee, '0.00');
    assert.equal(admPickedCancel.data.data.order.cancelledByRole, 'ADMIN');

    const admOutCancel = await jsonRequest(baseUrl, `/api/orders/${outOrder.id}/cancel`, {
      method: 'POST',
      token: adminToken,
      body: { reason: 'Customer unreachable', cancellationFeePaise: 2000 },
    });
    assert.equal(admOutCancel.status, 200);
    assert.equal(admOutCancel.data.data.order.status, 'FAILED');
    assert.equal(admOutCancel.data.data.order.cancellationFee, '20.00');

    // Concurrent cancellation racing with restaurant status update (PREPARING -> OUT_FOR_DELIVERY)
    const idemStatusRace = `ord-sr-${suffix}`;
    createdIdempotencyKeys.push(idemStatusRace);
    const srRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemStatusRace },
      body: concPayload,
    });
    assert.equal(srRes.status, 201);
    const srOrder = srRes.data.data.order;
    createdOrderIds.push(srOrder.id);
    await prisma.order.update({ where: { id: srOrder.id }, data: { status: 'PREPARING' } });

    const restaurantAdvanceTx = prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw`
        SELECT id, status, version FROM orders WHERE id = ${srOrder.id} FOR UPDATE
      `;
      const row = rows[0];
      if (row.status !== 'PREPARING') {
        return { advanced: false, status: row.status };
      }
      await tx.order.updateMany({
        where: { id: srOrder.id, version: row.version },
        data: { status: 'OUT_FOR_DELIVERY', version: { increment: 1 } },
      });
      return { advanced: true };
    });

    const [srAdvance, srCancel] = await Promise.all([
      restaurantAdvanceTx,
      jsonRequest(baseUrl, `/api/orders/${srOrder.id}/cancel`, {
        method: 'POST',
        token: cust1Token,
        body: { reason: 'Race with delivery' },
      }),
    ]);
    // Either restaurant advanced first (customer cancel gets 409) OR customer cancelled first (restaurant sees CANCELLED)
    if (srAdvance.advanced) {
      assert.equal(srCancel.status, 409);
    } else {
      assert.equal(srAdvance.status, 'CANCELLED');
      assert.equal(srCancel.status, 200);
    }

    // Concurrent cancel race vs status update / double-cancel -> at most 1 succeeds
    const idemRace = `ord-race-${suffix}`;
    createdIdempotencyKeys.push(idemRace);
    const raceOrdRes = await jsonRequest(baseUrl, '/api/orders', {
      method: 'POST',
      token: cust1Token,
      headers: { 'Idempotency-Key': idemRace },
      body: concPayload,
    });
    assert.equal(raceOrdRes.status, 201);
    const raceOrder = raceOrdRes.data.data.order;
    createdOrderIds.push(raceOrder.id);
    await prisma.order.update({ where: { id: raceOrder.id }, data: { status: 'CONFIRMED' } });
    await prisma.payment.updateMany({
      where: { orderId: raceOrder.id },
      data: { status: 'CAPTURED', paidAt: new Date() },
    });

    const [cRace1, cRace2] = await Promise.all([
      jsonRequest(baseUrl, `/api/orders/${raceOrder.id}/cancel`, {
        method: 'POST',
        token: cust1Token,
        body: { reason: 'Race 1' },
      }),
      jsonRequest(baseUrl, `/api/orders/${raceOrder.id}/cancel`, {
        method: 'POST',
        token: ownerToken,
        body: { reason: 'Race 2' },
      }),
    ]);
    const raceStatuses = [cRace1.status, cRace2.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [200, 409]);
    const raceRefundCount = await prisma.refundRequest.count({ where: { orderId: raceOrder.id } });
    assert.equal(raceRefundCount, 1);

    console.log('SUCCESS: All Milestone 4 Stage 2 unit, quote, checkout, idempotency, ownership, and cancellation tests passed.');
  } finally {
    if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
    else delete mongoose.connection.readyState;
    RestaurantCatalog.findOne = origCatFindOne;
    MenuCategory.find = origMenuCatFind;
    MenuItem.find = origMenuItemFind;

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
      await prisma.customerAddress.deleteMany({ where: { userId: { in: createdUserIds } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => {});
    }
    if (createdIdempotencyKeys.length > 0) {
      await prisma.idempotencyRecord
        .deleteMany({ where: { idempotencyKey: { in: createdIdempotencyKeys } } })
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

async function main() {
  runUnitTests();
  await runIntegrationTests();
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
