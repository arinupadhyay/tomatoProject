/**
 * Keeps destructive tests away from any MySQL or Redis that isn't set aside for them.
 *
 * Every test suite imports this first. They read ONLY these variables, never DATABASE_URL,
 * REDIS_URL or MONGODB_URI:
 *   ISOLATED_TEST_STORES=yes     your statement that both stores below are throwaway
 *   TEST_DATABASE_URL            a migrated, empty MySQL database
 *   TEST_REDIS_URL               an empty Redis database, with its number (redis://host:6379/15)
 *   TEST_MONGODB_URI             a MongoDB server, only for tests that call connectScratchMongo
 *
 * The run stops before changing anything if a variable is missing, if a test store is the one the
 * app is configured to use, or if either store already contains data.
 *
 * Import this before any app module, because src/config/env.js reads the environment on import.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

const RUN_MARKER_KEY = 'isolated-test-run';
const runId = crypto.randomUUID();

function refuse(reason) {
  return new Error(`Refusing to run destructive tests: ${reason} See scripts/lib/isolatedStores.js.`);
}

/** Identifies a store by where it is, ignoring credentials and options. */
function storeIdentity(rawUrl, defaultPort) {
  try {
    const { hostname, port, pathname } = new URL(rawUrl);
    const host = ['localhost', '[::1]', '::1'].includes(hostname) ? '127.0.0.1' : hostname;
    return `${host}:${port || defaultPort}/${pathname.replace(/^\//, '') || '0'}`;
  } catch {
    return null;
  }
}

function readAppEnvFile() {
  try {
    return dotenv.parse(fs.readFileSync(new URL('../../.env', import.meta.url)));
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw refuse('backend/.env could not be read to compare the stores.');
  }
}

function useIsolatedStore({ testVariable, appVariable, defaultPort, appEnvFile }) {
  const testUrl = process.env[testVariable]?.trim();
  const identity = testUrl && storeIdentity(testUrl, defaultPort);
  if (!identity) {
    throw refuse(`${testVariable} must be set to a valid URL.`);
  }
  for (const appUrl of [process.env[appVariable], appEnvFile[appVariable]]) {
    if (appUrl && storeIdentity(appUrl.trim(), defaultPort) === identity) {
      throw refuse(`${testVariable} is the same store as ${appVariable}.`);
    }
  }
  process.env[appVariable] = testUrl;
}

if (process.env.ISOLATED_TEST_STORES !== 'yes') {
  throw refuse('ISOLATED_TEST_STORES=yes is not set.');
}
const appEnvFile = readAppEnvFile();
if ([process.env.NODE_ENV, appEnvFile.NODE_ENV].includes('production')) {
  throw refuse('NODE_ENV is production.');
}
if (!/^rediss?:\/\/[^/]+\/\d+$/.test(process.env.TEST_REDIS_URL?.trim() ?? '')) {
  throw refuse('TEST_REDIS_URL must name its database number, such as redis://127.0.0.1:6379/15.');
}
useIsolatedStore({
  testVariable: 'TEST_DATABASE_URL',
  appVariable: 'DATABASE_URL',
  defaultPort: 3306,
  appEnvFile,
});
useIsolatedStore({
  testVariable: 'TEST_REDIS_URL',
  appVariable: 'REDIS_URL',
  defaultPort: 6379,
  appEnvFile,
});
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = '';

/**
 * Connects Mongoose to a new, randomly named database and returns a function that drops it again.
 * Nothing that already exists on the server is read or changed.
 */
export async function connectScratchMongo() {
  const uri = process.env.TEST_MONGODB_URI?.trim();
  if (!uri) {
    throw refuse('TEST_MONGODB_URI is not set.');
  }
  const dbName = `tomato_test_${runId.replaceAll('-', '')}`;
  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000 });
  return async () => {
    if (mongoose.connection.name !== dbName) {
      throw refuse('the MongoDB connection is not the scratch database.');
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  };
}

/** Checks that the MySQL database really is empty. Enough on its own for tests without Redis. */
export async function claimIsolatedDatabase(prisma) {
  const [users, restaurants, orders] = await Promise.all([
    prisma.user.count(),
    prisma.restaurant.count(),
    prisma.order.count(),
  ]);
  if (users + restaurants + orders > 0) {
    throw refuse('the MySQL database at TEST_DATABASE_URL is not empty.');
  }
}

/** Checks that both stores really are empty, then marks the Redis database as this run's own. */
export async function claimIsolatedStores({ prisma, redis }) {
  await claimIsolatedDatabase(prisma);
  if ((await redis.dbsize()) > 0) {
    throw refuse('the Redis database at TEST_REDIS_URL is not empty.');
  }
  if ((await redis.set(RUN_MARKER_KEY, runId, 'NX')) !== 'OK') {
    throw refuse('another test run is using the Redis database.');
  }
}

/** Call before every destructive step. */
export async function assertStoresClaimed(redis) {
  if ((await redis.get(RUN_MARKER_KEY)) !== runId) {
    throw refuse('this run does not own the Redis database.');
  }
}

/** Empties the Redis database this run claimed while it was empty. */
export async function releaseIsolatedStores(redis) {
  await assertStoresClaimed(redis);
  await redis.flushdb();
}
