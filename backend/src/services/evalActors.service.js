import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { getPrismaClient } from '../config/mysql.js';
import { MenuCategory, MenuItem, RestaurantCatalog } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { hashPassword } from '../utils/password.js';
import { startUserSession } from './auth.service.js';
import { syncRestaurantCatalog } from './catalogSync.service.js';
import { updateRiderAndWithdrawOffers } from './dispatch.service.js';
import { listMenuItems } from './menu.service.js';
import { isRiderLocationFresh, recordRiderLocation } from './riderLocation.service.js';

const METERS_PER_DEGREE = 111_195;
const BATCH_SIZE = 10;
const CREATE_ATTEMPTS = 3;
const CITY = 'Evaluation City';

const MENU_CATEGORY = 'Evaluation Menu';
const MENU_ITEMS = [
  { name: 'Paneer Tikka', dietaryType: 'VEG', basePricePaise: 24900 },
  { name: 'Chicken Biryani', dietaryType: 'NON_VEG', basePricePaise: 29900 },
  { name: 'Masala Dosa', dietaryType: 'VEG', basePricePaise: 12900 },
];

/** Metres from the requested centre. Restaurants stay well inside every rider's first search. */
const DISTANCE_RANGES = { restaurant: [0, 500], rider: [100, 1000], customer: [500, 2000] };

const ACTOR_SELECT = {
  id: true,
  email: true,
  phone: true,
  fullName: true,
  isActive: true,
  roles: { select: { role: true } },
  riderProfile: true,
  addresses: { orderBy: { createdAt: 'asc' }, take: 1 },
  ownedRestaurants: { orderBy: { createdAt: 'asc' }, take: 1 },
};

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Spreads actors around the centre. The same centre, kind and number always give one place. */
function placeNear({ lat, lng }, kind, number) {
  const [min, max] = DISTANCE_RANGES[kind];
  const distance = min + (max - min) * ((number * 0.618034) % 1);
  const angle = number * 2.399963;
  const latitude = lat + (distance * Math.cos(angle)) / METERS_PER_DEGREE;
  const longitude =
    lng + (distance * Math.sin(angle)) / (METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180));
  const wrapped = ((((longitude + 180) % 360) + 360) % 360) - 180;
  return { latitude: Number(latitude.toFixed(6)), longitude: Number(wrapped.toFixed(6)) };
}

const toPoint = ({ latitude, longitude }) => ({ lat: Number(latitude), lng: Number(longitude) });

/**
 * Finds an actor by its fixed name, or creates it with everything it needs in one nested write.
 *
 * The email and phone are deliberately not a valid address or number. Public registration refuses
 * both, so nobody can register one first, and no real account can ever match.
 */
async function findOrCreateUser(prisma, { key, role, fullName, passwordHash, related = {} }) {
  const email = `eval-${key}@invalid`;
  for (let attempt = 1; ; attempt += 1) {
    const existing = await prisma.user.findUnique({ where: { email }, select: ACTOR_SELECT });
    if (existing) {
      return existing;
    }
    try {
      return await prisma.user.create({
        data: {
          email,
          phone: `ev-${key}`,
          fullName,
          passwordHash: await passwordHash(),
          roles: { create: { role } },
          ...related,
        },
        select: ACTOR_SELECT,
      });
    } catch (err) {
      // A simultaneous request is creating the same actor, so look again.
      if (!['P2002', 'P2034'].includes(err?.code) || attempt >= CREATE_ATTEMPTS) {
        throw err;
      }
    }
  }
}

/** Creates a document with a fixed ID, so repeated and simultaneous requests can't duplicate it. */
async function createOnce(Model, idSource, data) {
  const _id = new mongoose.Types.ObjectId(digest(idSource).slice(0, 24));
  try {
    await Model.create({ _id, ...data });
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }
  return _id;
}

async function ensureMenu(restaurantId) {
  const categoryId = await createOnce(MenuCategory, `${restaurantId}:category`, {
    restaurantId,
    name: MENU_CATEGORY,
  });
  for (const [sortOrder, item] of MENU_ITEMS.entries()) {
    await createOnce(MenuItem, `${restaurantId}:${item.name}`, {
      restaurantId,
      categoryId,
      sortOrder,
      ...item,
    });
  }
  const items = await listMenuItems(restaurantId, { onlyAvailable: true });
  return items.map(({ _id, name, basePricePaise }) => ({ id: String(_id), name, pricePaise: basePricePaise }));
}

async function ensureCatalog(restaurant) {
  if (restaurant.catalogSyncStatus === 'SYNCED') {
    return;
  }
  // If only MySQL was reset, the previous restaurant's catalog still holds this unique slug.
  await RestaurantCatalog.deleteMany({ slug: restaurant.slug, restaurantId: { $ne: restaurant.id } });
  // Two simultaneous first syncs can collide once; the second try then finds the document.
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if ((await syncRestaurantCatalog(restaurant)).synced) return;
  }
  throw new AppError('The restaurant catalog could not be stored.', 503, 'CATALOG_SYNC_FAILED');
}

/** Makes a rider ready for the next run. A rider an admin has suspended stays suspended. */
async function prepareRider(profile, capacity, start) {
  const { rider } = await updateRiderAndWithdrawOffers({
    riderId: profile.id,
    decide: (current) =>
      current.availability === 'SUSPENDED' || !current.isVerified
        ? {}
        : {
            availability: 'AVAILABLE',
            // The rider may have accepted an order since they were picked, and the database
            // refuses a capacity below their deliveries.
            maxCapacity: Math.max(capacity, current.activeOrderCount),
          },
  });
  // Being online needs a recent position. Never move a rider who is reporting one or delivering.
  if (
    rider.availability === 'AVAILABLE' &&
    rider.activeOrderCount === 0 &&
    !(await isRiderLocationFresh(rider.id))
  ) {
    try {
      await recordRiderLocation({ riderId: rider.id, ...start });
    } catch (err) {
      if (err?.code !== 'STALE_LOCATION') throw err;
    }
  }
  return rider;
}

/**
 * The lowest actor numbers whose riders have no unfinished delivery. A delivery may be from an
 * earlier run or still in progress, and nothing here can tell. So a rider who has one is left
 * exactly as they are, and the next number takes their place with all its capacity free.
 */
async function pickFreeRiderNumbers(prisma, area, count) {
  const prefix = `eval-r-${area}-`;
  const busyRiders = await prisma.riderProfile.findMany({
    where: { activeOrderCount: { gt: 0 }, user: { email: { startsWith: prefix } } },
    select: { user: { select: { email: true } } },
  });
  const busy = new Set(busyRiders.map(({ user }) => Number.parseInt(user.email.slice(prefix.length), 10)));
  return numbersUpTo(count + busy.size)
    .filter((number) => !busy.has(number))
    .slice(0, count);
}

const numbersUpTo = (count) => Array.from({ length: count }, (_, i) => i + 1);

async function buildInBatches(numbers, build) {
  const results = [];
  for (let i = 0; i < numbers.length; i += BATCH_SIZE) {
    results.push(...(await Promise.all(numbers.slice(i, i + BATCH_SIZE).map(build))));
  }
  return results;
}

/**
 * Provisions or retrieves numbered evaluation actors around a point, each with a new session.
 *
 * The point is part of each actor's name: asking again for the same point returns the same actors,
 * and another point gets its own, so restaurants with orders never move. A larger count adds
 * actors. Riders with an unfinished delivery are replaced, see pickFreeRiderNumbers. The one admin
 * is shared, and only created and returned with `includeAdmin`, for callers that know the
 * evaluation secret. Must only be reachable through requireEvalAccess.
 */
export async function provisionEvalActors({
  riders,
  restaurants,
  customers,
  near,
  riderCapacity,
  includeAdmin = false,
  deviceInfo,
  ip,
}) {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  if (restaurants > 0 && mongoose.connection.readyState !== 1) {
    // Checked first, so a restaurant without a menu is never left behind.
    throw new AppError(
      'Catalog database (MongoDB) is temporarily unavailable.',
      503,
      'MONGODB_UNAVAILABLE',
    );
  }

  const area = digest(`${near.lat.toFixed(6)},${near.lng.toFixed(6)}`).slice(0, 8);
  // Nobody learns this password: the accounts are only reachable through the tokens returned here.
  let hash;
  const passwordHash = () => (hash ??= hashPassword(crypto.randomBytes(32).toString('hex')));

  async function actor(details) {
    const user = await findOrCreateUser(prisma, { ...details, passwordHash });
    if (!user.isActive || !user.roles.some(({ role }) => role === details.role)) {
      throw new AppError(`${user.fullName} has been disabled.`, 409, 'EVAL_ACTOR_DISABLED');
    }
    const { tokens } = await startUserSession({ user, activeRole: details.role, deviceInfo, ip });
    return {
      user,
      credentials: {
        role: details.role,
        token: tokens.accessToken,
        tokenExpiresIn: tokens.accessTokenExpiresIn,
        refreshToken: tokens.refreshToken,
      },
    };
  }

  const admin =
    includeAdmin && (await actor({ key: 'admin', role: 'ADMIN', fullName: 'Evaluation Admin' }));

  const restaurantActors = await buildInBatches(numbersUpTo(restaurants), async (number) => {
    const { user, credentials } = await actor({
      key: `o-${area}-${number}`,
      role: 'RESTAURANT_OWNER',
      fullName: `Evaluation Owner ${number}`,
      related: {
        ownedRestaurants: {
          create: {
            name: `Evaluation Kitchen ${number}`,
            // A double hyphen can't come from generateUniqueSlug, so no real restaurant has it.
            slug: `eval--${area}-${number}`,
            addressLine: `Evaluation Street ${number}`,
            city: CITY,
            ...placeNear(near, 'restaurant', number),
            verificationStatus: 'APPROVED',
            isActive: true,
            isOpen: true,
          },
        },
      },
    });
    const [restaurant] = user.ownedRestaurants;
    await ensureCatalog(restaurant);
    return {
      id: restaurant.id,
      ownerId: user.id,
      name: restaurant.name,
      ...credentials,
      isOpen: restaurant.isOpen,
      location: toPoint(restaurant),
      menu: await ensureMenu(restaurant.id),
    };
  });

  const riderNumbers = await pickFreeRiderNumbers(prisma, area, riders);
  const riderActors = await buildInBatches(riderNumbers, async (number) => {
    const start = placeNear(near, 'rider', number);
    const { user, credentials } = await actor({
      key: `r-${area}-${number}`,
      role: 'RIDER',
      fullName: `Evaluation Rider ${number}`,
      related: {
        riderProfile: {
          create: {
            vehicleType: 'SCOOTER',
            isVerified: true,
            availability: 'AVAILABLE',
            maxCapacity: riderCapacity,
          },
        },
      },
    });
    const rider = await prepareRider(user.riderProfile, riderCapacity, start);
    return {
      id: rider.id,
      userId: user.id,
      name: user.fullName,
      ...credentials,
      isVerified: rider.isVerified,
      availability: rider.availability,
      capacity: rider.maxCapacity,
      location: toPoint(start),
    };
  });

  const customerActors = await buildInBatches(numbersUpTo(customers), async (number) => {
    const { user, credentials } = await actor({
      key: `c-${area}-${number}`,
      role: 'CUSTOMER',
      fullName: `Evaluation Customer ${number}`,
      related: {
        // An order needs a saved address, so evaluators don't have to create one first.
        addresses: {
          create: {
            label: 'Evaluation',
            addressLine1: `Evaluation Home ${number}`,
            city: CITY,
            state: 'Evaluation',
            postalCode: '000000',
            ...placeNear(near, 'customer', number),
            isDefault: true,
          },
        },
      },
    });
    const [address] = user.addresses;
    return {
      id: user.id,
      name: user.fullName,
      ...credentials,
      deliveryAddressId: address.id,
      location: toPoint(address),
    };
  });

  return {
    ...(admin && {
      admin: { id: admin.user.id, name: admin.user.fullName, ...admin.credentials },
    }),
    riders: riderActors,
    restaurants: restaurantActors,
    customers: customerActors,
  };
}
