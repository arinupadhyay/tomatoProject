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
import { MenuCategory, MenuItem } from '../src/models/index.js';
import * as menuService from '../src/services/menu.service.js';
import { calculateMenuItemPrice } from '../src/utils/menuPricing.js';
import {
  createCategorySchema,
  createMenuItemSchema,
  updateCatalogProfileSchema,
} from '../src/validators/menu.validator.js';

if (!env.jwtAccessSecret) {
  env.jwtAccessSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.jwtRefreshSecret) {
  env.jwtRefreshSecret = crypto.randomBytes(32).toString('hex');
}

async function jsonRequest(baseUrl, path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function makeObjectId() {
  return new mongoose.Types.ObjectId().toString();
}

// ===========================================================================
// PART A: Pure Integer-Paise Pricing & Customization Unit Tests
// ===========================================================================
function runPricingUnitTests() {
  console.log('1. [UNIT] Testing integer-paise pricing, variants, customizations, and discounts...');

  const sampleItem = {
    _id: makeObjectId(),
    restaurantId: crypto.randomUUID(),
    categoryId: makeObjectId(),
    name: 'Margherita Pizza',
    basePricePaise: 24900, // Rs 249.00
    isAvailable: true,
    isDeleted: false,
    variants: [
      { variantId: 'reg', name: 'Regular', priceDeltaPaise: 0, isDefault: true, isAvailable: true },
      { variantId: 'med', name: 'Medium', priceDeltaPaise: 10000, isDefault: false, isAvailable: true },
      { variantId: 'lrg', name: 'Large', priceDeltaPaise: 20000, isDefault: false, isAvailable: false },
    ],
    customizationGroups: [
      {
        groupId: 'crust',
        name: 'Crust',
        minSelect: 1,
        maxSelect: 1,
        isRequired: true,
        options: [
          { optionId: 'thin', name: 'Thin Crust', priceDeltaPaise: 0, isAvailable: true },
          { optionId: 'pan', name: 'Cheese Burst', priceDeltaPaise: 7500, isAvailable: true },
        ],
      },
      {
        groupId: 'toppings',
        name: 'Extra Toppings',
        minSelect: 0,
        maxSelect: 2,
        isRequired: false,
        options: [
          { optionId: 'olives', name: 'Olives', priceDeltaPaise: 3000, isAvailable: true },
          { optionId: 'jalapeno', name: 'Jalapeno', priceDeltaPaise: 3500, isAvailable: true },
          { optionId: 'truffle', name: 'Truffle Oil', priceDeltaPaise: 9000, isAvailable: false },
        ],
      },
    ],
    discount: {
      type: 'PERCENT',
      value: 15,
      isActive: true,
      validFrom: new Date(Date.now() - 60_000),
      validUntil: new Date(Date.now() + 60_000),
    },
  };

  // Medium (24900 + 10000 = 34900) + Cheese Burst (7500) + Olives (3000) = 45400 gross
  // 15% of 45400 = 6810 -> 38590 final * 2 = 77180
  const quote = calculateMenuItemPrice({
    item: sampleItem,
    variantId: 'med',
    selectedOptionIds: ['pan', 'olives'],
    quantity: 2,
  });
  assert.equal(quote.unitGrossPaise, 45400);
  assert.equal(quote.unitDiscountPaise, 6810);
  assert.equal(quote.unitFinalPaise, 38590);
  assert.equal(quote.lineTotalPaise, 77180);

  // FLAT discount
  const flatItem = {
    ...sampleItem,
    discount: { type: 'FLAT', value: 5000, isActive: true },
  };
  const flatQuote = calculateMenuItemPrice({
    item: flatItem,
    selectedOptionIds: ['thin'],
    quantity: 1,
  });
  assert.equal(flatQuote.unitGrossPaise, 24900);
  assert.equal(flatQuote.unitDiscountPaise, 5000);
  assert.equal(flatQuote.unitFinalPaise, 19900);

  // Expired discount ignored
  const expiredQuote = calculateMenuItemPrice({
    item: {
      ...sampleItem,
      discount: {
        type: 'PERCENT',
        value: 50,
        isActive: true,
        validUntil: new Date(Date.now() - 1000),
      },
    },
    selectedOptionIds: ['thin'],
  });
  assert.equal(expiredQuote.unitDiscountPaise, 0);

  // Invalid discount date strings fail closed (discount = 0)
  const badDateQuote = calculateMenuItemPrice({
    item: {
      ...sampleItem,
      discount: {
        type: 'PERCENT',
        value: 50,
        isActive: true,
        validFrom: 'not-a-date',
      },
    },
    selectedOptionIds: ['thin'],
  });
  assert.equal(badDateQuote.unitDiscountPaise, 0);

  // BigInt percent discount precision near large safe integers (no overflow loss)
  const bigGross = 90_000_000_000_000; // 9e13 * 99 would exceed MAX_SAFE_INTEGER in float64
  const bigQuote = calculateMenuItemPrice({
    item: {
      ...sampleItem,
      basePricePaise: bigGross,
      variants: [],
      customizationGroups: [],
      discount: { type: 'PERCENT', value: 99, isActive: true },
    },
    quantity: 1,
  });
  assert.equal(bigQuote.unitDiscountPaise, Number((BigInt(bigGross) * 99n) / 100n));

  // Validation failures
  assert.throws(
    () => calculateMenuItemPrice({ item: sampleItem, variantId: 'lrg', selectedOptionIds: ['thin'] }),
    (err) => err.code === 'VARIANT_UNAVAILABLE',
  );
  assert.throws(
    () => calculateMenuItemPrice({ item: sampleItem, selectedOptionIds: [] }),
    (err) => err.code === 'CUSTOMIZATION_MIN_NOT_MET',
  );
  assert.throws(
    () => calculateMenuItemPrice({ item: sampleItem, selectedOptionIds: ['thin', 'pan'] }),
    (err) => err.code === 'CUSTOMIZATION_MAX_EXCEEDED',
  );
  assert.throws(
    () => calculateMenuItemPrice({ item: sampleItem, selectedOptionIds: ['thin', 'thin'] }),
    (err) => err.code === 'DUPLICATE_CUSTOMIZATION_OPTION',
  );
  assert.throws(
    () => calculateMenuItemPrice({ item: sampleItem, selectedOptionIds: ['thin', 'truffle'] }),
    (err) => err.code === 'CUSTOMIZATION_UNAVAILABLE',
  );
  assert.throws(
    () => calculateMenuItemPrice({ item: sampleItem, selectedOptionIds: ['thin'], quantity: 1.5 }),
    (err) => err.code === 'INVALID_QUANTITY',
  );
}

// ===========================================================================
// PART B: Validation & Mocked Mongoose Persistence Unit Tests
// ===========================================================================
function runValidationUnitTests() {
  console.log('2. [UNIT] Testing Zod validation rules and malicious/invalid input rejection...');

  const validCatId = makeObjectId();

  // Reject float price
  assert.equal(
    createMenuItemSchema.body.safeParse({
      categoryId: validCatId,
      name: 'Burger',
      basePricePaise: 199.5,
    }).success,
    false,
  );

  // Reject negative price
  assert.equal(
    createMenuItemSchema.body.safeParse({
      categoryId: validCatId,
      name: 'Burger',
      basePricePaise: -100,
    }).success,
    false,
  );

  // Reject PERCENT > 100
  assert.equal(
    createMenuItemSchema.body.safeParse({
      categoryId: validCatId,
      name: 'Burger',
      basePricePaise: 10000,
      discount: { type: 'PERCENT', value: 101, isActive: true },
    }).success,
    false,
  );

  // Reject FLAT > basePricePaise
  assert.equal(
    createMenuItemSchema.body.safeParse({
      categoryId: validCatId,
      name: 'Burger',
      basePricePaise: 10000,
      discount: { type: 'FLAT', value: 15000, isActive: true },
    }).success,
    false,
  );

  // Reject variant producing negative total price
  assert.equal(
    createMenuItemSchema.body.safeParse({
      categoryId: validCatId,
      name: 'Burger',
      basePricePaise: 5000,
      variants: [{ variantId: 'mini', name: 'Mini', priceDeltaPaise: -6000 }],
    }).success,
    false,
  );

  // Reject unknown/malicious fields (.strict())
  assert.equal(
    createCategorySchema.body.safeParse({
      name: 'Starters',
      restaurantId: 'hijack-id',
    }).success,
    false,
  );

  // Reject invalid operatingHours format
  assert.equal(
    updateCatalogProfileSchema.body.safeParse({
      operatingHours: [{ dayOfWeek: 1, openTime: '25:00', closeTime: '22:00' }],
    }).success,
    false,
  );
}

async function runMockedPersistenceUnitTests() {
  console.log('3. [UNIT - MOCKED MONGOOSE] Testing category/item CRUD, cross-restaurant isolation, and soft-delete...');

  // Save originals to restore cleanly
  const origReadyStateDescriptor = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origCatFindOne = MenuCategory.findOne;
  const origCatCreate = MenuCategory.create;
  const origCatFind = MenuCategory.find;
  const origCatCount = MenuCategory.countDocuments;
  const origItemCreate = MenuItem.create;
  const origItemFindOne = MenuItem.findOne;
  const origItemFind = MenuItem.find;
  const origItemCount = MenuItem.countDocuments;
  const origItemUpdateMany = MenuItem.updateMany;

  const categoriesStore = [];
  const itemsStore = [];

  Object.defineProperty(mongoose.connection, 'readyState', {
    configurable: true,
    get: () => 1,
  });

  function wrapDoc(obj) {
    return {
      ...obj,
      save: async function save() {
        return this;
      },
    };
  }

  MenuCategory.findOne = async (filter) => {
    const found = categoriesStore.find((c) => {
      if (filter._id && String(c._id) !== String(filter._id)) return false;
      if (filter.restaurantId && c.restaurantId !== filter.restaurantId) return false;
      if (filter.name && c.name !== filter.name) return false;
      if (filter.isDeleted !== undefined && c.isDeleted !== filter.isDeleted) return false;
      return true;
    });
    return found || null;
  };
  MenuCategory.create = async (doc) => {
    const created = wrapDoc({ _id: new mongoose.Types.ObjectId(), ...doc });
    categoriesStore.push(created);
    return created;
  };
  MenuCategory.find = (filter) => {
    const filtered = categoriesStore.filter(
      (c) =>
        c.restaurantId === filter.restaurantId &&
        c.isDeleted === filter.isDeleted &&
        (filter.isActive === undefined || c.isActive === filter.isActive),
    );
    return {
      select: () => ({ lean: async () => filtered }),
      sort: () => ({ lean: async () => filtered }),
    };
  };
  MenuCategory.countDocuments = async () => 0;

  MenuItem.create = async (doc) => {
    const created = wrapDoc({ _id: new mongoose.Types.ObjectId(), ...doc });
    itemsStore.push(created);
    return created;
  };
  MenuItem.findOne = async (filter) => {
    return (
      itemsStore.find(
        (i) =>
          (!filter._id || String(i._id) === String(filter._id)) &&
          (!filter.restaurantId || i.restaurantId === filter.restaurantId) &&
          (filter.isDeleted === undefined || i.isDeleted === filter.isDeleted),
      ) || null
    );
  };
  MenuItem.find = (filter) => {
    const validIds = (filter.categoryId?.$in || [filter.categoryId]).map(String);
    const filtered = itemsStore.filter(
      (i) =>
        i.restaurantId === filter.restaurantId &&
        i.isDeleted === filter.isDeleted &&
        validIds.includes(String(i.categoryId)),
    );
    return { sort: () => ({ lean: async () => filtered }) };
  };
  MenuItem.countDocuments = async (filter) =>
    itemsStore.filter(
      (i) =>
        i.restaurantId === filter.restaurantId &&
        String(i.categoryId) === String(filter.categoryId) &&
        i.isDeleted === filter.isDeleted,
    ).length;
  MenuItem.updateMany = async (filter, update) => {
    let count = 0;
    for (const item of itemsStore) {
      if (
        item.restaurantId === filter.restaurantId &&
        String(item.categoryId) === String(filter.categoryId) &&
        item.isDeleted === false
      ) {
        Object.assign(item, update.$set);
        count += 1;
      }
    }
    return { modifiedCount: count };
  };

  try {
    const restA = crypto.randomUUID();
    const restB = crypto.randomUUID();

    const catA = await menuService.createCategory(restA, { name: 'Pizzas', sortOrder: 1 });
    assert.equal(catA.name, 'Pizzas');

    // Duplicate category name in same restaurant rejected (409)
    await assert.rejects(
      () => menuService.createCategory(restA, { name: 'Pizzas' }),
      (err) => err.statusCode === 409 && err.code === 'DUPLICATE_CATEGORY_NAME',
    );

    // Same category name allowed in different restaurant
    const catB = await menuService.createCategory(restB, { name: 'Pizzas' });
    assert.equal(catB.restaurantId, restB);

    // Cross-restaurant category reference on item creation rejected (404)
    await assert.rejects(
      () =>
        menuService.createMenuItem(restA, {
          categoryId: String(catB._id),
          name: 'Cross-Restaurant Item',
          basePricePaise: 15000,
        }),
      (err) => err.statusCode === 404 && err.code === 'CATEGORY_NOT_FOUND',
    );

    // Create item in restA/catA with FLAT discount & negative variant delta
    const itemA = await menuService.createMenuItem(restA, {
      categoryId: String(catA._id),
      name: 'Farmhouse Pizza',
      basePricePaise: 29900,
      discount: { type: 'FLAT', value: 10000, isActive: true },
      variants: [
        { variantId: 'small', name: 'Small', priceDeltaPaise: -15000, isDefault: false, isAvailable: true },
      ],
    });
    assert.equal(itemA.basePricePaise, 29900);

    // Lowering basePricePaise below existing FLAT discount or negative variant delta must fail
    await assert.rejects(
      () => menuService.updateMenuItem(restA, String(itemA._id), { basePricePaise: 12000 }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_PRICE',
    );
    await assert.rejects(
      () => menuService.updateMenuItem(restA, String(itemA._id), { basePricePaise: 9000, variants: [] }),
      (err) => err.statusCode === 400 && err.code === 'INVALID_DISCOUNT',
    );

    // Deleting category with active items blocked unless ?cascade=true
    await assert.rejects(
      () => menuService.softDeleteCategory(restA, String(catA._id), { cascade: false }),
      (err) => err.statusCode === 409 && err.code === 'CATEGORY_HAS_ACTIVE_ITEMS',
    );

    // Cascade soft-deletes category and its items so no items are orphaned/exposed
    const delRes = await menuService.softDeleteCategory(restA, String(catA._id), { cascade: true });
    assert.equal(delRes.cascadedItemsCount, 1);

    // Repeated soft-delete on already-deleted category returns 404 safely
    await assert.rejects(
      () => menuService.softDeleteCategory(restA, String(catA._id), { cascade: true }),
      (err) => err.statusCode === 404 && err.code === 'CATEGORY_NOT_FOUND',
    );

    const remainingItems = await menuService.listMenuItems(restA);
    assert.equal(remainingItems.length, 0);
  } finally {
    if (origReadyStateDescriptor) {
      Object.defineProperty(mongoose.connection, 'readyState', origReadyStateDescriptor);
    } else {
      delete mongoose.connection.readyState;
    }
    MenuCategory.findOne = origCatFindOne;
    MenuCategory.create = origCatCreate;
    MenuCategory.find = origCatFind;
    MenuCategory.countDocuments = origCatCount;
    MenuItem.create = origItemCreate;
    MenuItem.findOne = origItemFindOne;
    MenuItem.find = origItemFind;
    MenuItem.countDocuments = origItemCount;
    MenuItem.updateMany = origItemUpdateMany;
  }
}

// ===========================================================================
// PART C: Live Integration Tests (MySQL + Redis RBAC, Auth & Fail-Closed 503)
// ===========================================================================
async function runHttpIntegrationTests() {
  console.log('4. [INTEGRATION - MYSQL/REDIS] Testing Stage 3 authorization, scoping, and fail-closed MongoDB boundary...');

  const mysqlOk = await connectMySQL();
  const redisOk = await connectRedis();
  assert.equal(mysqlOk, true);
  assert.equal(redisOk, true);
  await claimIsolatedStores({ prisma: getPrismaClient(), redis: getRedisClient() });

  const prisma = getPrismaClient();
  const redis = getRedisClient();
  await redis.del('rl:auth:127.0.0.1', 'rl:api:127.0.0.1', 'rl:auth:::ffff:127.0.0.1', 'rl:api:::ffff:127.0.0.1');

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = crypto.randomBytes(4).toString('hex');
  const password = 'StrongPassword#2026';
  const createdUserIds = [];
  const createdRestaurantIds = [];

  try {
    const regUser = async (prefix) => {
      const res = await jsonRequest(baseUrl, '/api/auth/register', {
        method: 'POST',
        body: {
          email: `${prefix}_${suffix}@example.com`,
          phone: `+170${Math.floor(10000000 + Math.random() * 89999999)}`,
          fullName: `${prefix} User`,
          password,
        },
      });
      assert.equal(res.status, 201);
      createdUserIds.push(res.data.data.user.id);
      return res.data.data;
    };

    const owner = await regUser('m3owner');
    const admin = await regUser('m3admin');
    const menuEditor = await regUser('m3editor');
    const orderOp = await regUser('m3op');
    const outsider = await regUser('m3out');

    await prisma.userRole.create({ data: { userId: admin.user.id, role: 'ADMIN' } });
    const adminSw = await jsonRequest(baseUrl, '/api/auth/switch-role', {
      method: 'POST',
      token: admin.tokens.accessToken,
      body: { role: 'ADMIN' },
    });
    const adminToken = adminSw.data.data.tokens.accessToken;

    const restCreate = await jsonRequest(baseUrl, '/api/restaurants', {
      method: 'POST',
      token: owner.tokens.accessToken,
      body: {
        name: `Stage3 Kitchen ${suffix}`,
        addressLine: '10 Menu Street',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
      },
    });
    assert.equal(restCreate.status, 201);
    const restaurantId = restCreate.data.data.restaurant.id;
    createdRestaurantIds.push(restaurantId);

    const verifyRes = await jsonRequest(baseUrl, `/api/admin/restaurants/${restaurantId}/verify`, {
      method: 'PATCH',
      token: adminToken,
      body: { action: 'APPROVE' },
    });
    assert.equal(verifyRes.status, 200);

    const ownerSw = await jsonRequest(baseUrl, '/api/auth/switch-role', {
      method: 'POST',
      token: owner.tokens.accessToken,
      body: { role: 'RESTAURANT_OWNER' },
    });
    const ownerToken = ownerSw.data.data.tokens.accessToken;

    await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/staff`, {
      method: 'POST',
      token: ownerToken,
      body: { userId: menuEditor.user.id, staffRole: 'MENU_EDITOR' },
    });
    await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/staff`, {
      method: 'POST',
      token: ownerToken,
      body: { userId: orderOp.user.id, staffRole: 'ORDER_OPERATOR' },
    });

    const fakeCatId = makeObjectId();
    const fakeItemId = makeObjectId();

    // 1. Unauthenticated -> 401
    assert.equal((await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/categories`)).status, 401);

    // 2. Outsider -> 403
    assert.equal(
      (await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/categories`, { token: outsider.tokens.accessToken })).status,
      403,
    );

    // 3. ORDER_OPERATOR blocked from category/item/catalog mutations (403)
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/categories`, {
          method: 'POST',
          token: orderOp.tokens.accessToken,
          body: { name: 'Drinks' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/items/${fakeItemId}`, {
          method: 'PATCH',
          token: orderOp.tokens.accessToken,
          body: { name: 'Hacked' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/catalog`, {
          method: 'PATCH',
          token: orderOp.tokens.accessToken,
          body: { description: 'Unauthorized' },
        })
      ).status,
      403,
    );

    // 4. ORDER_OPERATOR allowed availability endpoint -> reaches service & fails closed 503 when MongoDB is disconnected
    const opAvail = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurantId}/items/${fakeItemId}/availability`,
      {
        method: 'PATCH',
        token: orderOp.tokens.accessToken,
        body: { isAvailable: false },
      },
    );
    assert.equal(opAvail.status, 503);
    assert.equal(opAvail.data.code, 'MONGODB_UNAVAILABLE');

    // 5. MENU_EDITOR blocked from /catalog (403)
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/catalog`, {
          method: 'PATCH',
          token: menuEditor.tokens.accessToken,
          body: { description: 'Not allowed' },
        })
      ).status,
      403,
    );

    // 6. MENU_EDITOR validation runs before MongoDB (invalid input -> 400; valid input -> 503 MONGODB_UNAVAILABLE)
    const badItem = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/items`, {
      method: 'POST',
      token: menuEditor.tokens.accessToken,
      body: { categoryId: fakeCatId, name: 'Bad', basePricePaise: -50 },
    });
    assert.equal(badItem.status, 400);

    const validItemMongoDown = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/items`, {
      method: 'POST',
      token: menuEditor.tokens.accessToken,
      body: { categoryId: fakeCatId, name: 'Paneer Tikka', basePricePaise: 24900 },
    });
    assert.equal(validItemMongoDown.status, 503);
    assert.equal(validItemMongoDown.data.code, 'MONGODB_UNAVAILABLE');

    // 6b. NoSQL-injection-style query param and invalid categoryId query rejected with 400
    assert.equal(
      (
        await jsonRequest(
          baseUrl,
          `/api/restaurants/${restaurantId}/items?categoryId[$ne]=1`,
          { token: menuEditor.tokens.accessToken },
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await jsonRequest(
          baseUrl,
          `/api/restaurants/${restaurantId}/items?categoryId=invalid-id`,
          { token: menuEditor.tokens.accessToken },
        )
      ).status,
      400,
    );

    // 7. SUSPENDED restaurant blocks non-admin menu/availability mutations (403 RESTAURANT_SUSPENDED)
    await jsonRequest(baseUrl, `/api/admin/restaurants/${restaurantId}/verify`, {
      method: 'PATCH',
      token: adminToken,
      body: { action: 'SUSPEND', rejectionReason: 'Test suspension' },
    });
    const suspendedAvail = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurantId}/items/${fakeItemId}/availability`,
      {
        method: 'PATCH',
        token: orderOp.tokens.accessToken,
        body: { isAvailable: true },
      },
    );
    assert.equal(suspendedAvail.status, 403);
    assert.equal(suspendedAvail.data.code, 'RESTAURANT_SUSPENDED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const rId of createdRestaurantIds) {
      await prisma.restaurant.delete({ where: { id: rId } }).catch(() => {});
    }
    for (const uId of createdUserIds) {
      const fams = await redis.smembers(`auth:user:sessions:${uId}`);
      if (fams.length > 0) await redis.del(...fams.map((f) => `auth:session:${f}`));
      await redis.del(`auth:user:sessions:${uId}`);
      await prisma.user.delete({ where: { id: uId } }).catch(() => {});
    }
    await redis.del('rl:auth:127.0.0.1', 'rl:api:127.0.0.1', 'rl:auth:::ffff:127.0.0.1', 'rl:api:::ffff:127.0.0.1');
    await releaseIsolatedStores(getRedisClient());
    await disconnectRedis();
    await disconnectMySQL();
  }
}

async function main() {
  runPricingUnitTests();
  runValidationUnitTests();
  await runMockedPersistenceUnitTests();
  await runHttpIntegrationTests();
  console.log('SUCCESS: All Milestone 3 Stage 3 unit, mocked persistence, and MySQL/Redis integration tests passed.');
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
