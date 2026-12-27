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
import { computeCurrentlyOpen } from '../src/services/discovery.service.js';
import { discoverRestaurantsQuerySchema } from '../src/validators/discovery.validator.js';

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
// PART A: Unit Tests (Eligibility, Operating Hours, Query Validation)
// ===========================================================================
function runUnitTests() {
  console.log('1. [UNIT] Testing computeCurrentlyOpen & query validation...');

  const baseMysql = {
    verificationStatus: 'APPROVED',
    isActive: true,
    catalogSyncStatus: 'SYNCED',
    isOpen: true,
    temporaryClosedUntil: null,
  };

  // Monday 12:00 IST (06:30 UTC) (dayOfWeek = 1)
  const monNoonIst = new Date('2026-12-21T06:30:00.000Z');
  const hours = [{ dayOfWeek: 1, openTime: '09:00', closeTime: '22:00', isClosed: false }];

  assert.equal(computeCurrentlyOpen(baseMysql, hours, monNoonIst), true);
  assert.equal(computeCurrentlyOpen({ ...baseMysql, verificationStatus: 'PENDING_REVIEW' }, hours, monNoonIst), false);
  assert.equal(computeCurrentlyOpen({ ...baseMysql, verificationStatus: 'SUSPENDED' }, hours, monNoonIst), false);
  assert.equal(computeCurrentlyOpen({ ...baseMysql, isActive: false }, hours, monNoonIst), false);
  assert.equal(computeCurrentlyOpen({ ...baseMysql, catalogSyncStatus: 'PENDING' }, hours, monNoonIst), false);
  // Scheduled opening time MUST NOT open a manually closed restaurant
  assert.equal(computeCurrentlyOpen({ ...baseMysql, isOpen: false }, hours, monNoonIst), false);
  // Temporary closure overrides open status
  assert.equal(
    computeCurrentlyOpen(
      { ...baseMysql, temporaryClosedUntil: new Date('2026-12-21T08:00:00.000Z') },
      hours,
      monNoonIst,
    ),
    false,
  );
  // Outside operating hours closes restaurant (23:00 IST = 17:30 UTC)
  assert.equal(
    computeCurrentlyOpen(baseMysql, hours, new Date('2026-12-21T17:30:00.000Z')),
    false,
  );
  // Early morning IST (09:15 IST = 03:45 UTC) is open even though UTC clock is 03:45
  assert.equal(
    computeCurrentlyOpen(baseMysql, hours, new Date('2026-12-21T03:45:00.000Z')),
    true,
  );

  // Multiple intervals per day (lunch 11:00-15:00 IST, dinner 18:00-23:00 IST)
  const splitHours = [
    { dayOfWeek: 1, openTime: '11:00', closeTime: '15:00', isClosed: false },
    { dayOfWeek: 1, openTime: '18:00', closeTime: '23:00', isClosed: false },
  ];
  // 16:00 IST = 10:30 UTC (gap) -> closed; 19:30 IST = 14:00 UTC (dinner) -> open
  assert.equal(computeCurrentlyOpen(baseMysql, splitHours, new Date('2026-12-21T10:30:00.000Z')), false);
  assert.equal(computeCurrentlyOpen(baseMysql, splitHours, new Date('2026-12-21T14:00:00.000Z')), true);

  // Overnight interval crossing midnight in IST (Friday 18:00 -> Saturday 02:00 IST)
  // Saturday 01:00 IST = Friday 19:30 UTC; Saturday 02:30 IST = Friday 21:00 UTC
  const overnightHours = [{ dayOfWeek: 5, openTime: '18:00', closeTime: '02:00', isClosed: false }];
  assert.equal(computeCurrentlyOpen(baseMysql, overnightHours, new Date('2026-12-25T19:30:00.000Z')), true);
  assert.equal(computeCurrentlyOpen(baseMysql, overnightHours, new Date('2026-12-25T21:00:00.000Z')), false);
  // Manual closure overrides overnight schedule
  assert.equal(
    computeCurrentlyOpen({ ...baseMysql, isOpen: false }, overnightHours, new Date('2026-12-25T19:30:00.000Z')),
    false,
  );

  // Query validation: excessive pagination, partial geo, distance without geo, page+cursor, unknown fields
  assert.equal(discoverRestaurantsQuerySchema.query.safeParse({ limit: 500 }).success, false);
  assert.equal(discoverRestaurantsQuerySchema.query.safeParse({ page: 9999 }).success, false);
  assert.equal(discoverRestaurantsQuerySchema.query.safeParse({ lat: 12.9 }).success, false);
  assert.equal(discoverRestaurantsQuerySchema.query.safeParse({ sort: 'distance' }).success, false);
  assert.equal(discoverRestaurantsQuerySchema.query.safeParse({ page: 2, cursor: 'abc' }).success, false);
  assert.equal(discoverRestaurantsQuerySchema.query.safeParse({ $where: '1=1' }).success, false);
  assert.equal(discoverRestaurantsQuerySchema.query.safeParse({ city: 'Bengaluru', limit: 20 }).success, true);
}

// ===========================================================================
// PART B: Live MySQL/Redis + Mocked MongoDB Integration Tests
// ===========================================================================
async function runDiscoveryTests() {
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
  const createdUserIds = [];
  const createdRestaurantIds = [];

  try {
    console.log('2. [INTEGRATION - MYSQL/REDIS] Testing validation & fail-closed MongoDB boundary...');
    // Invalid query params & NoSQL injection rejected with 400 without auth
    assert.equal((await jsonRequest(baseUrl, '/api/discover/restaurants?limit=500')).status, 400);
    assert.equal((await jsonRequest(baseUrl, '/api/discover/restaurants?q[$ne]=1')).status, 400);
    assert.equal((await jsonRequest(baseUrl, '/api/discover/restaurants/bad-id/items/not-an-oid')).status, 400);

    // When MongoDB is disconnected, public discovery fails closed with 503
    const downRes = await jsonRequest(baseUrl, '/api/discover/restaurants?city=Bengaluru');
    assert.equal(downRes.status, 503);
    assert.equal(downRes.data.code, 'MONGODB_UNAVAILABLE');

    // Create real MySQL restaurants (approved+synced, pending, suspended, inactive)
    const owner = await prisma.user.create({
      data: {
        email: `s4owner_${suffix}@example.com`,
        phone: `+180${Math.floor(10000000 + Math.random() * 89999999)}`,
        fullName: 'Stage4 Owner',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$dummy$dummy',
      },
    });
    createdUserIds.push(owner.id);

    const catApprovedId = makeObjectId();
    const catDeletedId = makeObjectId();
    const itemValidId = makeObjectId();
    const itemSoftDeletedId = makeObjectId();
    const itemInDeletedCatId = makeObjectId();
    const itemOtherRestId = makeObjectId();

    const approvedRest = await prisma.restaurant.create({
      data: {
        ownerId: owner.id,
        mongoCatalogId: makeObjectId(),
        name: `Approved Bistro ${suffix}`,
        slug: `approved-bistro-${suffix}`,
        addressLine: '1 MG Road',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
        verificationStatus: 'APPROVED',
        isActive: true,
        isOpen: true,
        catalogSyncStatus: 'SYNCED',
        avgPrepTimeMin: 20,
      },
    });
    const pendingRest = await prisma.restaurant.create({
      data: {
        ownerId: owner.id,
        name: `Pending Forged ${suffix}`,
        slug: `pending-forged-${suffix}`,
        addressLine: '2 MG Road',
        city: 'Bengaluru',
        latitude: 12.9717,
        longitude: 77.5947,
        verificationStatus: 'PENDING_REVIEW',
        isActive: false,
        isOpen: false,
        catalogSyncStatus: 'PENDING',
      },
    });
    const suspendedRest = await prisma.restaurant.create({
      data: {
        ownerId: owner.id,
        mongoCatalogId: makeObjectId(),
        name: `Suspended Forged ${suffix}`,
        slug: `suspended-forged-${suffix}`,
        addressLine: '3 MG Road',
        city: 'Bengaluru',
        latitude: 12.9718,
        longitude: 77.5948,
        verificationStatus: 'SUSPENDED',
        isActive: false,
        isOpen: false,
        catalogSyncStatus: 'SYNCED',
      },
    });
    const otherApprovedRest = await prisma.restaurant.create({
      data: {
        ownerId: owner.id,
        mongoCatalogId: makeObjectId(),
        name: `Other Kitchen ${suffix}`,
        slug: `other-kitchen-${suffix}`,
        addressLine: '4 Indiranagar',
        city: 'Bengaluru',
        latitude: 12.9784,
        longitude: 77.6408,
        verificationStatus: 'APPROVED',
        isActive: true,
        isOpen: true,
        catalogSyncStatus: 'SYNCED',
        avgPrepTimeMin: 30,
      },
    });
    createdRestaurantIds.push(approvedRest.id, pendingRest.id, suspendedRest.id, otherApprovedRest.id);

    console.log('3. [HYBRID - LIVE MYSQL + MOCKED MONGOOSE] Testing MySQL authority over forged MongoDB flags & menu retrieval...');

    // Stub Mongoose models in-memory ONLY for Part 3 (explicitly labeled as mocked MongoDB)
    const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origCatFind = RestaurantCatalog.find;
    const origCatAggregate = RestaurantCatalog.aggregate;
    const origCatFindOne = RestaurantCatalog.findOne;
    const origMenuCatFind = MenuCategory.find;
    const origMenuCatFindOne = MenuCategory.findOne;
    const origMenuItemFind = MenuItem.find;
    const origMenuItemFindOne = MenuItem.findOne;

    const fakeCatalogs = [
      {
        restaurantId: approvedRest.id,
        name: approvedRest.name,
        slug: approvedRest.slug,
        description: 'Wood-fired pizzas',
        cuisines: ['Italian', 'Pizza'],
        tags: ['Bestseller'],
        city: 'Bengaluru',
        location: { type: 'Point', coordinates: [77.5946, 12.9716] },
        operatingHours: [],
        avgPrepTimeMin: 20,
        isDiscoverable: true,
        isOpen: true,
      },
      // Forged MongoDB documents claiming isDiscoverable: true for pending & suspended restaurants!
      {
        restaurantId: pendingRest.id,
        name: pendingRest.name,
        slug: pendingRest.slug,
        cuisines: ['Italian'],
        city: 'Bengaluru',
        location: { type: 'Point', coordinates: [77.5947, 12.9717] },
        operatingHours: [],
        avgPrepTimeMin: 20,
        isDiscoverable: true,
        isOpen: true,
      },
      {
        restaurantId: suspendedRest.id,
        name: suspendedRest.name,
        slug: suspendedRest.slug,
        cuisines: ['Italian'],
        city: 'Bengaluru',
        location: { type: 'Point', coordinates: [77.5948, 12.9718] },
        operatingHours: [],
        avgPrepTimeMin: 20,
        isDiscoverable: true,
        isOpen: true,
      },
      {
        restaurantId: otherApprovedRest.id,
        name: otherApprovedRest.name,
        slug: otherApprovedRest.slug,
        cuisines: ['North Indian'],
        city: 'Bengaluru',
        location: { type: 'Point', coordinates: [77.6408, 12.9784] },
        operatingHours: [],
        avgPrepTimeMin: 30,
        isDiscoverable: true,
        isOpen: true,
      },
    ];

    const fakeMenuCategories = [
      { _id: catApprovedId, restaurantId: approvedRest.id, name: 'Pizzas', sortOrder: 0, isActive: true, isDeleted: false },
      { _id: catDeletedId, restaurantId: approvedRest.id, name: 'Deleted Cat', sortOrder: 1, isActive: false, isDeleted: true },
    ];

    const fakeMenuItems = [
      {
        _id: itemValidId,
        restaurantId: approvedRest.id,
        categoryId: catApprovedId,
        name: 'Margherita',
        dietaryType: 'VEG',
        basePricePaise: 25000,
        discount: { type: 'PERCENT', value: 10, isActive: true },
        variants: [{ variantId: 'reg', name: 'Regular', priceDeltaPaise: 0, isDefault: true, isAvailable: true }],
        customizationGroups: [],
        isAvailable: true,
        isDeleted: false,
        sortOrder: 0,
      },
      {
        _id: itemSoftDeletedId,
        restaurantId: approvedRest.id,
        categoryId: catApprovedId,
        name: 'Deleted Pizza',
        dietaryType: 'VEG',
        basePricePaise: 20000,
        isAvailable: true,
        isDeleted: true,
        sortOrder: 1,
      },
      {
        _id: itemInDeletedCatId,
        restaurantId: approvedRest.id,
        categoryId: catDeletedId,
        name: 'Orphaned Item',
        dietaryType: 'VEG',
        basePricePaise: 20000,
        isAvailable: true,
        isDeleted: false,
        sortOrder: 2,
      },
      {
        _id: itemOtherRestId,
        restaurantId: otherApprovedRest.id,
        categoryId: makeObjectId(),
        name: 'Other Restaurant Curry',
        dietaryType: 'NON_VEG',
        basePricePaise: 32000,
        isAvailable: true,
        isDeleted: false,
        sortOrder: 0,
      },
    ];

    Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 1 });
    RestaurantCatalog.find = (filter) => {
      const base = filter.$and ? filter.$and[0] : filter;
      const cursorClause = filter.$and ? filter.$and[1] : null;
      let matched = fakeCatalogs.filter((c) => {
        if (base.city && !base.city.test(c.city)) return false;
        if (base.cuisines && !c.cuisines.some((cu) => base.cuisines.test(cu))) return false;
        if (base.name && !base.name.test(c.name)) return false;
        if (cursorClause?.$or) {
          const ok = cursorClause.$or.some((branch) =>
            Object.entries(branch).every(([k, cond]) => {
              if (cond && typeof cond === 'object' && '$gt' in cond) {
                return c[k] > cond.$gt;
              }
              return c[k] === cond;
            }),
          );
          if (!ok) return false;
        }
        return c.isDiscoverable === true;
      });
      let skipN = 0;
      const builder = {
        sort(sortSpec) {
          if (sortSpec?.name) {
            matched = [...matched].sort((a, b) => {
              if (a.name !== b.name) return a.name < b.name ? -1 : 1;
              if (a.restaurantId !== b.restaurantId) return a.restaurantId < b.restaurantId ? -1 : 1;
              return 0;
            });
          } else if (sortSpec?.avgPrepTimeMin) {
            matched = [...matched].sort((a, b) => {
              if (a.avgPrepTimeMin !== b.avgPrepTimeMin) return a.avgPrepTimeMin - b.avgPrepTimeMin;
              if (a.restaurantId !== b.restaurantId) return a.restaurantId < b.restaurantId ? -1 : 1;
              return 0;
            });
          }
          return builder;
        },
        skip(n) {
          skipN = n;
          return builder;
        },
        limit(n) {
          return { lean: async () => matched.slice(skipN, skipN + n) };
        },
      };
      return builder;
    };
    RestaurantCatalog.aggregate = async (pipeline) => {
      const geoNear = pipeline.find((s) => s.$geoNear)?.$geoNear;
      const sortStage = pipeline.find((s) => s.$sort)?.$sort;
      const matchStage = pipeline.find((s) => s.$match)?.$match;
      const skipStage = pipeline.find((s) => s.$skip !== undefined)?.$skip ?? 0;
      const limitStage = pipeline.find((s) => s.$limit !== undefined)?.$limit;

      const [qLng, qLat] = geoNear.near.coordinates;
      const toRad = (deg) => (deg * Math.PI) / 180;
      const calcDist = (lat1, lng1, lat2, lng2) => {
        const R = 6371000;
        const dLat = toRad(lat2 - lat1);
        const dLng = toRad(lng2 - lng1);
        const a =
          Math.sin(dLat / 2) ** 2 +
          Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
        return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      };

      const base = geoNear.query || {};
      let docs = fakeCatalogs
        .filter((c) => {
          if (base.city && !base.city.test(c.city)) return false;
          if (base.cuisines && !c.cuisines.some((cu) => base.cuisines.test(cu))) return false;
          if (base.name && !base.name.test(c.name)) return false;
          return c.isDiscoverable === true;
        })
        .map((c) => ({
          ...c,
          distanceMeters: calcDist(qLat, qLng, c.location.coordinates[1], c.location.coordinates[0]),
        }))
        .filter((c) => {
          if (geoNear.maxDistance !== undefined && c.distanceMeters > geoNear.maxDistance) return false;
          if (geoNear.minDistance !== undefined && c.distanceMeters < geoNear.minDistance) return false;
          return true;
        });

      if (sortStage?.distanceMeters) {
        docs.sort((a, b) => {
          if (a.distanceMeters !== b.distanceMeters) return a.distanceMeters - b.distanceMeters;
          return a.restaurantId < b.restaurantId ? -1 : a.restaurantId > b.restaurantId ? 1 : 0;
        });
      }

      if (matchStage?.$or) {
        docs = docs.filter((c) =>
          matchStage.$or.some((branch) =>
            Object.entries(branch).every(([k, cond]) => {
              if (cond && typeof cond === 'object' && '$gt' in cond) {
                return c[k] > cond.$gt;
              }
              return c[k] === cond;
            }),
          ),
        );
      }

      if (skipStage > 0) docs = docs.slice(skipStage);
      if (limitStage !== undefined) docs = docs.slice(0, limitStage);
      return docs;
    };
    RestaurantCatalog.findOne = (filter) => ({
      lean: async () =>
        fakeCatalogs.find((c) => c.restaurantId === filter.restaurantId && c.isDiscoverable) || null,
    });
    MenuCategory.find = (filter) => ({
      sort: () => ({
        lean: async () =>
          fakeMenuCategories.filter(
            (c) => c.restaurantId === filter.restaurantId && c.isDeleted === false && c.isActive === true,
          ),
      }),
    });
    MenuCategory.findOne = (filter) => ({
      select: () => ({
        lean: async () =>
          fakeMenuCategories.find(
            (c) =>
              String(c._id) === String(filter._id) &&
              c.restaurantId === filter.restaurantId &&
              c.isDeleted === false &&
              c.isActive === true,
          ) || null,
      }),
    });
    MenuItem.find = (filter) => {
      const catIds = (filter.categoryId?.$in || [filter.categoryId]).map(String);
      const matched = fakeMenuItems.filter(
        (i) =>
          i.restaurantId === filter.restaurantId &&
          i.isDeleted === false &&
          catIds.includes(String(i.categoryId)) &&
          (!filter.dietaryType || i.dietaryType === filter.dietaryType),
      );
      return { sort: () => ({ lean: async () => matched }) };
    };
    MenuItem.findOne = (filter) => ({
      lean: async () =>
        fakeMenuItems.find(
          (i) =>
            String(i._id) === String(filter._id) &&
            i.restaurantId === filter.restaurantId &&
            i.isDeleted === false,
        ) || null,
    });

    try {
      // Discovery must return ONLY approved+synced restaurants (forged pending/suspended filtered out by MySQL!)
      const disc = await jsonRequest(
        baseUrl,
        `/api/discover/restaurants?city=Bengaluru&cuisine=Italian&lat=12.9716&lng=77.5946&sort=distance`,
      );
      assert.equal(disc.status, 200);
      assert.equal(disc.data.data.restaurants.length, 1);
      assert.equal(disc.data.data.restaurants[0].id, approvedRest.id);
      assert.equal(disc.data.data.restaurants[0].ownerId, undefined, 'Never expose internal ownerId');
      assert.equal(disc.data.data.restaurants[0].currentlyOpen, true);

      // Alias GET /api/restaurants also works
      const aliasRes = await jsonRequest(baseUrl, `/api/restaurants?q=${encodeURIComponent(suffix)}`);
      assert.equal(aliasRes.status, 200);
      assert.equal(aliasRes.data.data.restaurants.length, 2);

      // Keyset cursor pagination across 2 eligible restaurants (limit=1 -> nextCursor -> page 2, zero duplicates)
      const curPage1 = await jsonRequest(
        baseUrl,
        `/api/discover/restaurants?q=${encodeURIComponent(suffix)}&sort=name&limit=1`,
      );
      assert.equal(curPage1.status, 200);
      assert.equal(curPage1.data.data.restaurants.length, 1);
      assert.equal(curPage1.data.data.pagination.hasMore, true);
      assert.ok(curPage1.data.data.pagination.nextCursor);

      const curPage2 = await jsonRequest(
        baseUrl,
        `/api/discover/restaurants?q=${encodeURIComponent(suffix)}&sort=name&limit=1&cursor=${encodeURIComponent(curPage1.data.data.pagination.nextCursor)}`,
      );
      assert.equal(curPage2.status, 200);
      assert.equal(curPage2.data.data.restaurants.length, 1);
      assert.notEqual(curPage2.data.data.restaurants[0].id, curPage1.data.data.restaurants[0].id);

      // Invalid cursor & cursor/filter mismatch & page+cursor rejected with 400
      assert.equal(
        (await jsonRequest(baseUrl, `/api/discover/restaurants?cursor=not-valid-base64`)).status,
        400,
      );
      assert.equal(
        (
          await jsonRequest(
            baseUrl,
            `/api/discover/restaurants?q=${encodeURIComponent(suffix)}&sort=prepTime&limit=1&cursor=${encodeURIComponent(curPage1.data.data.pagination.nextCursor)}`,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await jsonRequest(
            baseUrl,
            `/api/discover/restaurants?q=${encodeURIComponent(suffix)}&city=Mumbai&sort=name&limit=1&cursor=${encodeURIComponent(curPage1.data.data.pagination.nextCursor)}`,
          )
        ).status,
        400,
      );
      assert.equal(
        (
          await jsonRequest(
            baseUrl,
            `/api/discover/restaurants?q=${encodeURIComponent(suffix)}&sort=name&page=2&limit=1&cursor=${encodeURIComponent(curPage1.data.data.pagination.nextCursor)}`,
          )
        ).status,
        400,
      );

      // More than 2,500 ineligible candidates (2,520 forged docs) before 1 eligible restaurant:
      // Request 1 scans 2,500 ineligible docs -> returns scanTruncated: true, hasMore: true, nextCursor != null.
      // Request 2 with cursor resumes from #2,500, skips remaining 20 ineligible docs, and finds the eligible restaurant!
      const hugeForgedBatch = Array.from({ length: 2520 }, (_, idx) => ({
        restaurantId: crypto.randomUUID(),
        name: `Forged Huge ${String(idx).padStart(4, '0')} ${suffix}`,
        slug: `forged-huge-${idx}-${suffix}`,
        cuisines: ['HugeBatch'],
        city: 'HugeBatchCity',
        location: { type: 'Point', coordinates: [77.59, 12.97] },
        operatingHours: [],
        avgPrepTimeMin: 15,
        isDiscoverable: true,
        isOpen: true,
      }));
      fakeCatalogs.push(...hugeForgedBatch);
      fakeCatalogs.push({
        ...fakeCatalogs[0],
        name: `ZZZ Eligible After 2520 ${suffix}`,
        cuisines: ['HugeBatch'],
        city: 'HugeBatchCity',
      });

      const scan1 = await jsonRequest(
        baseUrl,
        `/api/discover/restaurants?city=HugeBatchCity&sort=name&limit=5`,
      );
      assert.equal(scan1.status, 200);
      assert.equal(scan1.data.data.restaurants.length, 0);
      assert.equal(scan1.data.data.pagination.scanTruncated, true);
      assert.equal(scan1.data.data.pagination.hasMore, true);
      assert.ok(scan1.data.data.pagination.nextCursor, 'Must return continuation cursor after scan limit');

      let cursorToken = scan1.data.data.pagination.nextCursor;
      let foundInContinuation = [];
      let hops = 0;
      while (cursorToken && hops < 10) {
        hops += 1;
        const nextScan = await jsonRequest(
          baseUrl,
          `/api/discover/restaurants?city=HugeBatchCity&sort=name&limit=5&cursor=${encodeURIComponent(cursorToken)}`,
        );
        assert.equal(nextScan.status, 200);
        foundInContinuation.push(...nextScan.data.data.restaurants);
        cursorToken = nextScan.data.data.pagination.nextCursor;
        if (!nextScan.data.data.pagination.hasMore) break;
      }
      assert.equal(foundInContinuation.length, 1);
      assert.equal(foundInContinuation[0].id, approvedRest.id);
      assert.equal(cursorToken, null);
      fakeCatalogs.splice(4);

      // Stable tie-breaking when two eligible restaurants share the exact same name
      const origName0 = fakeCatalogs[0].name;
      const origName3 = fakeCatalogs[3].name;
      fakeCatalogs[0].name = `Same Name Bistro ${suffix}`;
      fakeCatalogs[3].name = `Same Name Bistro ${suffix}`;
      const tie1 = await jsonRequest(
        baseUrl,
        `/api/discover/restaurants?q=${encodeURIComponent(`Same Name Bistro ${suffix}`)}&sort=name&limit=1`,
      );
      assert.equal(tie1.status, 200);
      assert.equal(tie1.data.data.restaurants.length, 1);
      const tie2 = await jsonRequest(
        baseUrl,
        `/api/discover/restaurants?q=${encodeURIComponent(`Same Name Bistro ${suffix}`)}&sort=name&limit=1&cursor=${encodeURIComponent(tie1.data.data.pagination.nextCursor)}`,
      );
      assert.equal(tie2.status, 200);
      assert.equal(tie2.data.data.restaurants.length, 1);
      assert.notEqual(tie2.data.data.restaurants[0].id, tie1.data.data.restaurants[0].id);
      fakeCatalogs[0].name = origName0;
      fakeCatalogs[3].name = origName3;

      // Geo discovery & continuation tests:
      // 1) > 2,500 ineligible forged docs closer than 2 equal-distance eligible restaurants ->
      //    scanTruncated: true, hasMore: true, nextCursor != null, and continuing with nextCursor
      //    returns both equal-distance restaurants in deterministic restaurantId order!
      const geoHugeForged = Array.from({ length: 2520 }, (_, idx) => ({
        restaurantId: crypto.randomUUID(),
        name: `Geo Forged ${idx}`,
        slug: `geo-forged-${idx}-${suffix}`,
        cuisines: ['GeoOnly'],
        city: 'GeoCity',
        location: { type: 'Point', coordinates: [77.5946, 12.9716] },
        operatingHours: [],
        avgPrepTimeMin: 15,
        isDiscoverable: true,
        isOpen: true,
      }));
      fakeCatalogs.push(
        ...geoHugeForged,
        {
          ...fakeCatalogs[0],
          location: { type: 'Point', coordinates: [77.6408, 12.9784] },
          cuisines: ['GeoOnly'],
          city: 'GeoCity',
        },
        {
          ...fakeCatalogs[3],
          location: { type: 'Point', coordinates: [77.6408, 12.9784] },
          cuisines: ['GeoOnly'],
          city: 'GeoCity',
        },
      );

      const geoScan1 = await jsonRequest(
        baseUrl,
        `/api/discover/restaurants?city=GeoCity&lat=12.9716&lng=77.5946&sort=distance&limit=1`,
      );
      assert.equal(geoScan1.status, 200);
      assert.equal(geoScan1.data.data.restaurants.length, 0);
      assert.equal(geoScan1.data.data.pagination.scanTruncated, true);
      assert.equal(geoScan1.data.data.pagination.hasMore, true);
      assert.ok(geoScan1.data.data.pagination.nextCursor, 'Geo scan truncation must return nextCursor');

      let geoCursor = geoScan1.data.data.pagination.nextCursor;
      const geoCollected = [];
      let geoHops = 0;
      while (geoCursor && geoHops < 10) {
        geoHops += 1;
        const nextGeo = await jsonRequest(
          baseUrl,
          `/api/discover/restaurants?city=GeoCity&lat=12.9716&lng=77.5946&sort=distance&limit=1&cursor=${encodeURIComponent(geoCursor)}`,
        );
        assert.equal(nextGeo.status, 200);
        geoCollected.push(...nextGeo.data.data.restaurants);
        geoCursor = nextGeo.data.data.pagination.nextCursor;
        if (!nextGeo.data.data.pagination.hasMore) break;
      }

      assert.equal(geoCollected.length, 2);
      assert.notEqual(geoCollected[0].id, geoCollected[1].id);
      assert.equal(geoCollected[0].distanceMeters, geoCollected[1].distanceMeters);
      assert.ok(geoCollected[0].id < geoCollected[1].id, 'Equal-distance ties must sort by restaurantId');
      assert.equal(geoCursor, null);

      // Geo cursor bound to lat/lng/radiusKm (changing lat returns 400 INVALID_CURSOR)
      assert.equal(
        (
          await jsonRequest(
            baseUrl,
            `/api/discover/restaurants?city=GeoCity&lat=12.98&lng=77.5946&sort=distance&limit=1&cursor=${encodeURIComponent(geoScan1.data.data.pagination.nextCursor)}`,
          )
        ).status,
        400,
      );
      fakeCatalogs.splice(4);

      // Public detail for pending/suspended restaurant returns 404 despite forged MongoDB doc
      assert.equal((await jsonRequest(baseUrl, `/api/discover/restaurants/${pendingRest.slug}`)).status, 404);
      assert.equal((await jsonRequest(baseUrl, `/api/discover/restaurants/${suspendedRest.id}`)).status, 404);

      // Public menu excludes deleted categories, soft-deleted items, and orphaned items
      const menuRes = await jsonRequest(baseUrl, `/api/discover/restaurants/${approvedRest.slug}/menu`);
      assert.equal(menuRes.status, 200);
      assert.equal(menuRes.data.data.categories.length, 1);
      assert.equal(menuRes.data.data.categories[0].items.length, 1);
      const item = menuRes.data.data.categories[0].items[0];
      assert.equal(item.id, itemValidId);
      assert.equal(item.basePricePaise, 25000);
      assert.equal(item.discountPaise, 2500);
      assert.equal(item.effectiveBasePricePaise, 22500);

      // Cross-restaurant item access returns 404
      assert.equal(
        (await jsonRequest(baseUrl, `/api/discover/restaurants/${approvedRest.id}/items/${itemOtherRestId}`)).status,
        404,
      );

      // Soft-deleted item & item in deleted category return 404
      assert.equal(
        (await jsonRequest(baseUrl, `/api/discover/restaurants/${approvedRest.id}/items/${itemSoftDeletedId}`)).status,
        404,
      );
      assert.equal(
        (await jsonRequest(baseUrl, `/api/discover/restaurants/${approvedRest.id}/items/${itemInDeletedCatId}`)).status,
        404,
      );

      // Valid item retrieval returns 200
      const itemDetail = await jsonRequest(
        baseUrl,
        `/api/discover/restaurants/${approvedRest.slug}/items/${itemValidId}`,
      );
      assert.equal(itemDetail.status, 200);
      assert.equal(itemDetail.data.data.item.effectiveBasePricePaise, 22500);
    } finally {
      if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
      else delete mongoose.connection.readyState;
      RestaurantCatalog.find = origCatFind;
      RestaurantCatalog.aggregate = origCatAggregate;
      RestaurantCatalog.findOne = origCatFindOne;
      MenuCategory.find = origMenuCatFind;
      MenuCategory.findOne = origMenuCatFindOne;
      MenuItem.find = origMenuItemFind;
      MenuItem.findOne = origMenuItemFindOne;
    }

    console.log('SUCCESS: All Milestone 3 Stage 4 unit, MySQL authority, and discovery tests passed.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const rId of createdRestaurantIds) {
      await prisma.restaurant.delete({ where: { id: rId } }).catch(() => {});
    }
    for (const uId of createdUserIds) {
      await prisma.user.delete({ where: { id: uId } }).catch(() => {});
    }
    await redis.del('rl:auth:127.0.0.1', 'rl:api:127.0.0.1', 'rl:auth:::ffff:127.0.0.1', 'rl:api:::ffff:127.0.0.1');
    await releaseIsolatedStores(getRedisClient());
    await disconnectRedis();
    await disconnectMySQL();
  }
}

async function main() {
  runUnitTests();
  await runDiscoveryTests();
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
