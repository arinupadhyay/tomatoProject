import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { getPrismaClient } from '../config/mysql.js';
import { MenuCategory, MenuItem, RestaurantCatalog } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { computeDiscountPaise, isDiscountCurrentlyActive } from '../utils/menuPricing.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Tomato Live single-city deployment evaluates restaurant operating hours in Asia/Kolkata.
export const DEFAULT_RESTAURANT_TIMEZONE = 'Asia/Kolkata';

const WEEKDAY_TO_INDEX = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getLocalClockInTimezone(date, timeZone = DEFAULT_RESTAURANT_TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const dayOfWeek = WEEKDAY_TO_INDEX[map.weekday];
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    dayOfWeek,
    hhmm: `${hour}:${map.minute}`,
  };
}

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

function requireMongoReady() {
  if (mongoose.connection.readyState !== 1) {
    throw new AppError(
      'Catalog database (MongoDB) is temporarily unavailable.',
      503,
      'MONGODB_UNAVAILABLE',
    );
  }
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/**
 * Computes whether a restaurant is currently open using:
 * 1. Authoritative MySQL eligibility (APPROVED + isActive + catalog SYNCED)
 * 2. Authoritative MySQL manual availability (isOpen) & temporaryClosedUntil
 * 3. MongoDB operatingHours (can only close outside hours; never opens an unapproved/closed restaurant)
 */
export function computeCurrentlyOpen(
  mysqlRestaurant,
  operatingHours = [],
  now = new Date(),
  timeZone = DEFAULT_RESTAURANT_TIMEZONE,
) {
  if (
    !mysqlRestaurant ||
    mysqlRestaurant.verificationStatus !== 'APPROVED' ||
    mysqlRestaurant.isActive !== true ||
    mysqlRestaurant.catalogSyncStatus !== 'SYNCED'
  ) {
    return false;
  }

  if (mysqlRestaurant.isOpen !== true) {
    return false;
  }

  if (
    mysqlRestaurant.temporaryClosedUntil &&
    new Date(mysqlRestaurant.temporaryClosedUntil).getTime() > now.getTime()
  ) {
    return false;
  }

  if (Array.isArray(operatingHours) && operatingHours.length > 0) {
    const { dayOfWeek: day, hhmm: currentHm } = getLocalClockInTimezone(now, timeZone);
    const prevDay = (day + 6) % 7;

    const todayIntervals = operatingHours.filter((h) => h.dayOfWeek === day && !h.isClosed);
    const prevOvernightIntervals = operatingHours.filter(
      (h) => h.dayOfWeek === prevDay && !h.isClosed && h.closeTime < h.openTime,
    );

    const openInTodayInterval = todayIntervals.some(({ openTime, closeTime }) => {
      if (openTime <= closeTime) {
        return currentHm >= openTime && currentHm < closeTime;
      }
      // Overnight interval starting today (e.g. 18:00 -> 02:00)
      return currentHm >= openTime;
    });

    const openInPrevOvernight = prevOvernightIntervals.some(
      ({ closeTime }) => currentHm < closeTime,
    );

    if (!openInTodayInterval && !openInPrevOvernight) {
      return false;
    }
  }

  return true;
}

function formatPublicRestaurantSummary(mysqlRow, catalogRow, distanceMeters = null, now = new Date()) {
  const currentlyOpen = computeCurrentlyOpen(mysqlRow, catalogRow?.operatingHours, now);
  const summary = {
    id: mysqlRow.id,
    name: mysqlRow.name,
    slug: mysqlRow.slug,
    description: catalogRow?.description || '',
    cuisines: catalogRow?.cuisines || [],
    tags: catalogRow?.tags || [],
    logoUrl: catalogRow?.logoUrl || null,
    bannerUrl: catalogRow?.bannerUrl || null,
    addressLine: mysqlRow.addressLine,
    city: mysqlRow.city,
    location: {
      latitude: Number(mysqlRow.latitude),
      longitude: Number(mysqlRow.longitude),
    },
    avgPrepTimeMin: mysqlRow.avgPrepTimeMin,
    currentlyOpen,
    temporaryClosedUntil: mysqlRow.temporaryClosedUntil || null,
  };

  if (distanceMeters !== null) {
    summary.distanceMeters = distanceMeters;
  }

  return summary;
}

function formatPublicMenuItem(item, now = new Date()) {
  const baseDiscountPaise = computeDiscountPaise(item.basePricePaise, item.discount, now);
  const effectiveBasePricePaise = item.basePricePaise - baseDiscountPaise;

  return {
    id: String(item._id),
    categoryId: String(item.categoryId),
    name: item.name,
    description: item.description || '',
    imageUrl: item.imageUrl || null,
    dietaryType: item.dietaryType,
    basePricePaise: item.basePricePaise,
    discountPaise: baseDiscountPaise,
    effectiveBasePricePaise,
    hasActiveDiscount: isDiscountCurrentlyActive(item.discount, now) && baseDiscountPaise > 0,
    discount: item.discount
      ? {
          type: item.discount.type,
          value: item.discount.value,
          isActive: isDiscountCurrentlyActive(item.discount, now),
          validUntil: item.discount.validUntil || null,
        }
      : { type: 'NONE', value: 0, isActive: false, validUntil: null },
    variants: (item.variants || []).map((v) => ({
      variantId: v.variantId,
      name: v.name,
      priceDeltaPaise: v.priceDeltaPaise,
      isDefault: Boolean(v.isDefault),
      isAvailable: Boolean(v.isAvailable),
    })),
    customizationGroups: (item.customizationGroups || []).map((g) => ({
      groupId: g.groupId,
      name: g.name,
      minSelect: g.minSelect,
      maxSelect: g.maxSelect,
      isRequired: Boolean(g.isRequired),
      options: (g.options || []).map((o) => ({
        optionId: o.optionId,
        name: o.name,
        priceDeltaPaise: o.priceDeltaPaise,
        isAvailable: Boolean(o.isAvailable),
      })),
    })),
    isAvailable: Boolean(item.isAvailable),
    sortOrder: item.sortOrder,
  };
}

/**
 * Authoritatively resolves a single publicly eligible restaurant from MySQL.
 * Fails closed with 404 if unapproved, inactive, suspended, or catalog-unsynced.
 */
async function requirePublicRestaurantInMySQL(slugOrId) {
  const prisma = requirePrisma();
  const where = UUID_REGEX.test(slugOrId) ? { id: slugOrId } : { slug: slugOrId.toLowerCase() };

  const restaurant = await prisma.restaurant.findUnique({
    where,
    select: {
      id: true,
      mongoCatalogId: true,
      name: true,
      slug: true,
      addressLine: true,
      city: true,
      latitude: true,
      longitude: true,
      isOpen: true,
      isActive: true,
      verificationStatus: true,
      temporaryClosedUntil: true,
      catalogSyncStatus: true,
      avgPrepTimeMin: true,
    },
  });

  if (
    !restaurant ||
    restaurant.verificationStatus !== 'APPROVED' ||
    restaurant.isActive !== true ||
    restaurant.catalogSyncStatus !== 'SYNCED'
  ) {
    throw new AppError('Restaurant not found.', 404, 'RESTAURANT_NOT_FOUND');
  }

  return restaurant;
}

function buildFilterHash({ q, city, cuisine, openNow, sort, lat, lng, radiusKm }) {
  const hasGeo = lat !== undefined && lng !== undefined;
  const canonical = JSON.stringify({
    q: q || null,
    city: city ? city.toLowerCase() : null,
    cuisine: cuisine ? cuisine.toLowerCase() : null,
    openNow: openNow || null,
    sort,
    lat: hasGeo ? lat : null,
    lng: hasGeo ? lng : null,
    radiusKm: hasGeo ? radiusKm : null,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursorStr, expectedSort, expectedFilterHash, hasGeo) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursorStr, 'base64url').toString('utf8'));
  } catch {
    throw new AppError('Invalid pagination cursor.', 400, 'INVALID_CURSOR');
  }

  if (
    !parsed ||
    parsed.sort !== expectedSort ||
    parsed.fh !== expectedFilterHash ||
    typeof parsed.restaurantId !== 'string'
  ) {
    throw new AppError(
      'Pagination cursor does not match current query filters or sort order.',
      400,
      'INVALID_CURSOR',
    );
  }

  if (hasGeo && (typeof parsed.distanceMeters !== 'number' || !Number.isFinite(parsed.distanceMeters))) {
    throw new AppError('Invalid geographic pagination cursor.', 400, 'INVALID_CURSOR');
  }

  return parsed;
}

function buildKeysetCursorFilter(cursorData, sort, hasGeo) {
  if (!cursorData) return null;
  if (hasGeo) {
    return {
      $or: [
        { distanceMeters: { $gt: cursorData.distanceMeters } },
        {
          distanceMeters: cursorData.distanceMeters,
          restaurantId: { $gt: cursorData.restaurantId },
        },
      ],
    };
  }
  if (sort === 'name') {
    return {
      $or: [
        { name: { $gt: cursorData.name } },
        { name: cursorData.name, restaurantId: { $gt: cursorData.restaurantId } },
      ],
    };
  }
  // prepTime / relevance: { avgPrepTimeMin: 1, restaurantId: 1 }
  return {
    $or: [
      { avgPrepTimeMin: { $gt: cursorData.avgPrepTimeMin } },
      { avgPrepTimeMin: cursorData.avgPrepTimeMin, restaurantId: { $gt: cursorData.restaurantId } },
    ],
  };
}

/**
 * Public restaurant discovery with iterative batch scanning (and keyset cursor support)
 * across MongoDB + authoritative MySQL eligibility gating.
 *
 * Avoids fixed candidate caps (e.g. max 200) so pages > 10 and batches with many
 * MySQL-ineligible candidates never return premature empty/incomplete pages.
 */
export async function discoverPublicRestaurants(query) {
  const prisma = requirePrisma();
  requireMongoReady();

  const { q, city, cuisine, openNow, lat, lng, radiusKm, sort, limit, cursor } = query;
  const page = query.page ?? 1;
  const baseFilter = { isDiscoverable: true };

  if (city) {
    baseFilter.city = new RegExp(`^${escapeRegex(city)}$`, 'i');
  }
  if (cuisine) {
    baseFilter.cuisines = new RegExp(`^${escapeRegex(cuisine)}$`, 'i');
  }
  if (q) {
    baseFilter.name = new RegExp(escapeRegex(q), 'i');
  }

  const hasGeo = lat !== undefined && lng !== undefined;

  const projection = {
    restaurantId: 1,
    name: 1,
    slug: 1,
    description: 1,
    cuisines: 1,
    tags: 1,
    logoUrl: 1,
    bannerUrl: 1,
    city: 1,
    location: 1,
    operatingHours: 1,
    avgPrepTimeMin: 1,
  };

  let mongoSort = {};
  if (hasGeo) {
    mongoSort = { distanceMeters: 1, restaurantId: 1 };
  } else if (sort === 'name') {
    mongoSort = { name: 1, restaurantId: 1 };
  } else {
    mongoSort = { avgPrepTimeMin: 1, restaurantId: 1 };
  }

  const filterHash = buildFilterHash({ q, city, cuisine, openNow, sort, lat, lng, radiusKm });
  const parsedCursor = cursor ? decodeCursor(cursor, sort, filterHash, hasGeo) : null;
  const targetOffset = parsedCursor ? 0 : (page - 1) * limit;
  const neededEligibleCount = targetOffset + limit + 1;

  const batchSize = Math.min(Math.max(limit * 2, 25), 100);
  const maxBatches = 25; // Bounded scan guard (at most 2,500 candidates per request)

  const eligible = [];
  let mongoSkip = 0;
  let exhausted = false;
  let lastScannedCatalog = null;
  const now = new Date();

  for (let batch = 0; batch < maxBatches && eligible.length < neededEligibleCount; batch += 1) {
    let catalogDocs;

    if (hasGeo) {
      // $geoNear computes exact spherical distanceMeters and uses the 2dsphere index,
      // allowing deterministic (distanceMeters, restaurantId) keyset cursor continuation.
      const geoNearStage = {
        $geoNear: {
          near: { type: 'Point', coordinates: [lng, lat] },
          distanceField: 'distanceMeters',
          maxDistance: Math.round(radiusKm * 1000),
          spherical: true,
          query: baseFilter,
        },
      };
      if (parsedCursor) {
        geoNearStage.$geoNear.minDistance = Math.max(0, parsedCursor.distanceMeters - 0.001);
      }

      const pipeline = [geoNearStage, { $sort: mongoSort }];
      const cursorClause = buildKeysetCursorFilter(parsedCursor, sort, true);
      if (cursorClause) {
        pipeline.push({ $match: cursorClause });
      }
      if (mongoSkip > 0) {
        pipeline.push({ $skip: mongoSkip });
      }
      pipeline.push({ $limit: batchSize });
      pipeline.push({ $project: { ...projection, distanceMeters: 1 } });

      catalogDocs = await RestaurantCatalog.aggregate(pipeline);
    } else {
      const cursorClause = buildKeysetCursorFilter(parsedCursor, sort, false);
      const mongoFilter = cursorClause ? { $and: [baseFilter, cursorClause] } : baseFilter;

      let qBuilder = RestaurantCatalog.find(mongoFilter, projection).sort(mongoSort);
      if (mongoSkip > 0) {
        qBuilder = qBuilder.skip(mongoSkip);
      }
      catalogDocs = await qBuilder.limit(batchSize).lean();
    }

    if (catalogDocs.length === 0) {
      exhausted = true;
      break;
    }

    lastScannedCatalog = catalogDocs[catalogDocs.length - 1];

    const candidateIds = catalogDocs.map((d) => d.restaurantId);
    const mysqlRows = await prisma.restaurant.findMany({
      where: {
        id: { in: candidateIds },
        verificationStatus: 'APPROVED',
        isActive: true,
        catalogSyncStatus: 'SYNCED',
      },
      select: {
        id: true,
        name: true,
        slug: true,
        addressLine: true,
        city: true,
        latitude: true,
        longitude: true,
        isOpen: true,
        isActive: true,
        verificationStatus: true,
        temporaryClosedUntil: true,
        catalogSyncStatus: true,
        avgPrepTimeMin: true,
      },
    });

    const mysqlById = new Map(mysqlRows.map((r) => [r.id, r]));

    for (const cat of catalogDocs) {
      const mysqlRow = mysqlById.get(cat.restaurantId);
      if (!mysqlRow) {
        continue;
      }

      const distanceMeters = hasGeo
        ? typeof cat.distanceMeters === 'number'
          ? Math.round(cat.distanceMeters)
          : haversineMeters(lat, lng, Number(mysqlRow.latitude), Number(mysqlRow.longitude))
        : null;

      const item = formatPublicRestaurantSummary(mysqlRow, cat, distanceMeters, now);
      if (openNow === 'true' && !item.currentlyOpen) continue;
      if (openNow === 'false' && item.currentlyOpen) continue;

      eligible.push({
        publicItem: item,
        cursorAnchor: {
          restaurantId: cat.restaurantId,
          name: cat.name,
          avgPrepTimeMin: cat.avgPrepTimeMin,
          distanceMeters: hasGeo ? cat.distanceMeters : undefined,
        },
      });
    }

    if (catalogDocs.length < batchSize) {
      exhausted = true;
      break;
    }
    mongoSkip += catalogDocs.length;
  }

  const pagedEntries = eligible.slice(targetOffset, targetOffset + limit);
  const paged = pagedEntries.map((e) => e.publicItem);
  const scanTruncated = !exhausted && eligible.length < neededEligibleCount;
  const hasMore = eligible.length > targetOffset + limit || scanTruncated;

  let nextCursor = null;
  if (hasMore) {
    // If we stopped because we found limit+1 eligible items, resume after the last returned item's
    // MongoDB index/distance key. If we hit the scan cap before finding limit+1 items, resume after
    // the last scanned MongoDB candidate (including ineligible ones) so the caller is never stuck.
    const anchor =
      eligible.length > targetOffset + limit && pagedEntries.length > 0
        ? pagedEntries[pagedEntries.length - 1].cursorAnchor
        : lastScannedCatalog
          ? {
              restaurantId: lastScannedCatalog.restaurantId,
              name: lastScannedCatalog.name,
              avgPrepTimeMin: lastScannedCatalog.avgPrepTimeMin,
              distanceMeters: hasGeo ? lastScannedCatalog.distanceMeters : undefined,
            }
          : null;

    if (anchor) {
      nextCursor = encodeCursor({
        sort,
        fh: filterHash,
        ...anchor,
      });
    }
  }

  return {
    restaurants: paged,
    pagination: {
      page: parsedCursor ? null : page,
      limit,
      hasMore,
      scanTruncated,
      nextCursor,
    },
  };
}

/**
 * Public restaurant detail by ID or slug.
 */
export async function getPublicRestaurantDetails(slugOrId) {
  const mysqlRow = await requirePublicRestaurantInMySQL(slugOrId);
  requireMongoReady();

  const catalog = await RestaurantCatalog.findOne(
    { restaurantId: mysqlRow.id, isDiscoverable: true },
    {
      restaurantId: 1,
      description: 1,
      cuisines: 1,
      tags: 1,
      logoUrl: 1,
      bannerUrl: 1,
      operatingHours: 1,
    },
  ).lean();

  if (!catalog) {
    throw new AppError('Restaurant not found.', 404, 'RESTAURANT_NOT_FOUND');
  }

  const now = new Date();
  return {
    ...formatPublicRestaurantSummary(mysqlRow, catalog, null, now),
    operatingHours: catalog.operatingHours || [],
  };
}

/**
 * Public menu retrieval for an eligible restaurant.
 */
export async function getPublicRestaurantMenu(slugOrId, { categoryId, dietaryType, onlyAvailable } = {}) {
  const mysqlRow = await requirePublicRestaurantInMySQL(slugOrId);
  requireMongoReady();

  const catalog = await RestaurantCatalog.findOne(
    { restaurantId: mysqlRow.id, isDiscoverable: true },
    { operatingHours: 1, cuisines: 1, tags: 1, logoUrl: 1, bannerUrl: 1, description: 1 },
  ).lean();

  if (!catalog) {
    throw new AppError('Restaurant not found.', 404, 'RESTAURANT_NOT_FOUND');
  }

  const categories = await MenuCategory.find(
    { restaurantId: mysqlRow.id, isDeleted: false, isActive: true },
    { name: 1, description: 1, sortOrder: 1 },
  )
    .sort({ sortOrder: 1, createdAt: 1 })
    .lean();

  const activeCategoryIds = categories.map((c) => c._id);

  if (categoryId) {
    const matches = activeCategoryIds.some((id) => String(id) === String(categoryId));
    if (!matches) {
      throw new AppError('Menu category not found.', 404, 'CATEGORY_NOT_FOUND');
    }
  }

  const itemFilter = {
    restaurantId: mysqlRow.id,
    isDeleted: false,
    categoryId: categoryId ? categoryId : { $in: activeCategoryIds },
  };
  if (dietaryType) {
    itemFilter.dietaryType = dietaryType;
  }
  if (onlyAvailable === 'true') {
    itemFilter.isAvailable = true;
  }

  const itemProjection = {
    _id: 1,
    categoryId: 1,
    name: 1,
    description: 1,
    imageUrl: 1,
    dietaryType: 1,
    basePricePaise: 1,
    discount: 1,
    variants: 1,
    customizationGroups: 1,
    isAvailable: 1,
    sortOrder: 1,
  };

  const items = activeCategoryIds.length
    ? await MenuItem.find(itemFilter, itemProjection).sort({ sortOrder: 1, createdAt: 1 }).lean()
    : [];

  const now = new Date();
  const itemsByCategory = new Map();
  for (const item of items) {
    const key = String(item.categoryId);
    if (!itemsByCategory.has(key)) itemsByCategory.set(key, []);
    itemsByCategory.get(key).push(formatPublicMenuItem(item, now));
  }

  const filteredCategories = categoryId
    ? categories.filter((c) => String(c._id) === String(categoryId))
    : categories;

  return {
    restaurant: formatPublicRestaurantSummary(mysqlRow, catalog, null, now),
    categories: filteredCategories.map((cat) => ({
      id: String(cat._id),
      name: cat.name,
      description: cat.description || '',
      sortOrder: cat.sortOrder,
      items: itemsByCategory.get(String(cat._id)) || [],
    })),
  };
}

/**
 * Public individual menu item retrieval for an eligible restaurant.
 */
export async function getPublicMenuItem(slugOrId, itemId) {
  const mysqlRow = await requirePublicRestaurantInMySQL(slugOrId);
  requireMongoReady();

  const item = await MenuItem.findOne({
    _id: itemId,
    restaurantId: mysqlRow.id,
    isDeleted: false,
  }).lean();

  if (!item) {
    throw new AppError('Menu item not found.', 404, 'MENU_ITEM_NOT_FOUND');
  }

  const category = await MenuCategory.findOne({
    _id: item.categoryId,
    restaurantId: mysqlRow.id,
    isDeleted: false,
    isActive: true,
  })
    .select('_id name')
    .lean();

  if (!category) {
    throw new AppError('Menu item not found.', 404, 'MENU_ITEM_NOT_FOUND');
  }

  return {
    restaurantId: mysqlRow.id,
    category: { id: String(category._id), name: category.name },
    item: formatPublicMenuItem(item, new Date()),
  };
}
