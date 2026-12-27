/**
 * Starts every other test suite with unsafe stores and checks that each one refuses to run and
 * changes nothing.
 *
 * How to run it safely: see scripts/lib/isolatedStores.js. MongoDB is not needed.
 */
import {
  claimIsolatedStores,
  releaseIsolatedStores,
} from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';

const PARALLEL = 4;
const SUITE_TIMEOUT_MS = 60_000;

// These write to neither MySQL nor Redis, so what is stored there doesn't matter to them:
// one reads SELECT 1, one uses a new MongoDB database and one uses only fakes.
const WITHOUT_STORE_WRITES = ['test-mysql.js', 'test-mongodb.js', 'test-routing-stage4b.js'];

const scriptsDir = fileURLToPath(new URL('.', import.meta.url));
const suites = fs
  .readdirSync(scriptsDir)
  .filter((name) => /^test-.*\.js$/.test(name) && name !== 'test-isolation-guard.js');

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
const SAFE = {
  ISOLATED_TEST_STORES: 'yes',
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  // Nothing listens here, so a suite that gets this far can't reach a real MongoDB either.
  TEST_MONGODB_URI: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=500',
  DATABASE_URL: 'mysql://nobody:nothing@127.0.0.1:1/app',
  REDIS_URL: 'redis://127.0.0.1:1/0',
  MONGODB_URI: 'mongodb://127.0.0.1:1/app',
  NODE_ENV: 'test',
};

function runSuite(name, overrides) {
  const env = { ...process.env, ...SAFE, ...overrides };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [`${scriptsDir}${name}`], { env, timeout: SUITE_TIMEOUT_MS });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ name, code, output }));
  });
}

let passed = 0;
async function allRefuse(title, names, overrides, reason) {
  const queue = [...names];
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (queue.length > 0) {
        const { name, code, output } = await runSuite(queue.shift(), overrides);
        assert.ok(code > 0, `${name} must fail when ${title}, exit code ${code}`);
        assert.ok(output.includes('Refusing to run destructive tests'), `${name}: ${output.slice(-500)}`);
        assert.ok(output.includes(reason), `${name}: ${output.slice(-500)}`);
        assert.doesNotMatch(output, /SUCCESS|PASS:/, name);
      }
    }),
  );
  passed += 1;
  console.log(`  ok ${passed} - all ${names.length} suites refuse when ${title}`);
}

async function main() {
  assert.ok(suites.length >= 24, 'the suites were not found');
  assert.equal(await connectMySQL(), true, 'MySQL must be connected');
  assert.equal(await connectRedis(), true, 'Redis must be connected');
  const prisma = getPrismaClient();
  const redis = getRedisClient();
  await claimIsolatedStores({ prisma, redis });

  let user;
  try {
    await allRefuse(
      'only DATABASE_URL, REDIS_URL and MONGODB_URI are set',
      suites,
      { ISOLATED_TEST_STORES: undefined, TEST_DATABASE_URL: undefined, TEST_REDIS_URL: undefined,
        DATABASE_URL: TEST_DATABASE_URL, REDIS_URL: TEST_REDIS_URL },
      'ISOLATED_TEST_STORES=yes is not set',
    );
    await allRefuse(
      'the test database is the configured one',
      suites,
      { DATABASE_URL: TEST_DATABASE_URL },
      'TEST_DATABASE_URL is the same store as DATABASE_URL',
    );
    await allRefuse(
      'the test Redis is the configured one',
      suites,
      { REDIS_URL: TEST_REDIS_URL },
      'TEST_REDIS_URL is the same store as REDIS_URL',
    );
    await allRefuse('NODE_ENV is production', suites, { NODE_ENV: 'production' }, 'NODE_ENV is production');

    const tag = crypto.randomBytes(6).toString('hex');
    user = await prisma.user.create({
      data: { email: `guard_${tag}@example.com`, phone: `+1${tag}`, fullName: 'Kept', passwordHash: 'none' },
    });
    const keysBefore = (await redis.keys('*')).sort();
    await allRefuse(
      'the test database already contains data',
      suites.filter((name) => !WITHOUT_STORE_WRITES.includes(name)),
      {},
      'the MySQL database at TEST_DATABASE_URL is not empty',
    );
    assert.deepEqual(await prisma.user.findMany(), [user], 'the existing data must be untouched');
    assert.deepEqual((await redis.keys('*')).sort(), keysBefore, 'Redis must be untouched');
    console.log(`SUCCESS: All ${passed} isolation guard checks passed for ${suites.length} suites.`);
  } finally {
    if (user) await prisma.user.delete({ where: { id: user.id } });
    await releaseIsolatedStores(redis);
  }
}

main()
  .catch((err) => {
    console.error('TEST FAILED:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectRedis();
    await disconnectMySQL();
  });
