/**
 * The rate limits, with two real server processes that share one Redis.
 * How to run it safely: see scripts/lib/isolatedStores.js. MongoDB is not needed.
 */
// Must stay first: it points the app at the test stores before any app module reads the env.
import {
  assertStoresClaimed,
  claimIsolatedStores,
  releaseIsolatedStores,
} from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';
import { startServer } from './lib/serverProcess.js';

const LIMIT = 6000; // the default: no server here sets API_RATE_LIMIT_PER_MIN, except in the last tests
const BATCH = 100;

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok ${passed} - ${name}`);
}

const health = (server, ip) =>
  fetch(`${server.baseUrl}/api/health`, { headers: { 'X-Forwarded-For': ip } });
const login = (server, ip) =>
  fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'X-Forwarded-For': ip, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong password' }),
  });

/** Sends `count` requests, BATCH at a time, to the servers in turn. Counts the answers by status. */
async function sendMany(send, servers, count, ip) {
  const statuses = {};
  for (let sent = 0; sent < count; sent += BATCH) {
    const size = Math.min(BATCH, count - sent);
    const answers = await Promise.all(
      Array.from({ length: size }, async (_, i) => {
        const res = await send(servers[i % servers.length], ip);
        await res.arrayBuffer();
        return res.status;
      }),
    );
    for (const status of answers) statuses[status] = (statuses[status] ?? 0) + 1;
  }
  return statuses;
}

async function assertRefused(res, windowSec) {
  assert.equal(res.status, 429);
  const retryAfter = Number(res.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= windowSec, `Retry-After ${retryAfter}`);
  const body = await res.json();
  assert.deepEqual([body.status, body.code], ['error', 'RATE_LIMITED']);
  return retryAfter;
}

async function runTests(servers, redis) {
  await test(`by default ${LIMIT} requests a minute pass over two processes together, and the next is refused`, async () => {
    assert.deepEqual(await sendMany(health, servers, LIMIT, '203.0.113.1'), { 200: LIMIT });
    for (const server of servers) await assertRefused(await health(server, '203.0.113.1'), 60);
  });
  await test('another IP address has its own count', async () => {
    const res = await health(servers[0], '203.0.113.2');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('ratelimit'), new RegExp(`limit=${LIMIT}, remaining=${LIMIT - 1}`));
  });
  await test('waiting for Retry-After is enough', async () => {
    const [key] = await redis.keys('rl:api:*203.0.113.1');
    await redis.pexpire(key, 1500); // the rest of the minute, shortened
    const retryAfter = await assertRefused(await health(servers[0], '203.0.113.1'), 2);
    await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
    assert.equal((await health(servers[1], '203.0.113.1')).status, 200);
  });
  await test('sign-in keeps its limit of 20 in 15 minutes, whatever the general one is', async () => {
    assert.deepEqual(await sendMany(login, servers, 20, '203.0.113.3'), { 401: 20 });
    for (const server of servers) {
      assert.ok((await assertRefused(await login(server, '203.0.113.3'), 900)) > 800);
    }
    assert.equal((await health(servers[0], '203.0.113.3')).status, 200, 'other endpoints still answer');
  });
  await test('the limit is a setting', async () => {
    const server = await startServer({ NODE_ENV: 'staging', MONGODB_URI: '', TRUST_PROXY: '1', API_RATE_LIMIT_PER_MIN: '30' });
    try {
      await server.ready();
      assert.deepEqual(await sendMany(health, [server], 31, '203.0.113.4'), { 200: 30, 429: 1 });
    } finally {
      await server.stop();
    }
  });
  await test('a limit that makes no sense stops the server', async () => {
    await Promise.all(
      ['0', '-5', 'many', '1000000'].map(async (value) => {
        const server = await startServer({ API_RATE_LIMIT_PER_MIN: value });
        assert.ok((await server.exited) > 0);
        assert.match(server.log(), /API_RATE_LIMIT_PER_MIN/);
      }),
    );
  });
}

try {
  assert.equal(await connectMySQL(), true, 'MySQL must be connected');
  assert.equal(await connectRedis(), true, 'Redis must be connected');
  const redis = getRedisClient();
  await claimIsolatedStores({ prisma: getPrismaClient(), redis });
  const servers = [];
  try {
    const settings = {
      NODE_ENV: 'staging',
      MONGODB_URI: '',
      TRUST_PROXY: '1', // so that the test can choose the client's address
      API_RATE_LIMIT_PER_MIN: '', // the default, whatever backend/.env says
    };
    servers.push(await startServer(settings), await startServer(settings));
    await Promise.all(servers.map((server) => server.ready()));
    await runTests(servers, redis);
  } finally {
    await Promise.all(servers.map((server) => server.stop()));
    await assertStoresClaimed(redis);
    const keys = await redis.keys('rl:*');
    if (keys.length > 0) await redis.del(keys);
    await releaseIsolatedStores(redis);
  }
  console.log(`SUCCESS: All ${passed} rate limit tests passed.`);
} catch (err) {
  console.error('TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  await disconnectRedis();
  await disconnectMySQL();
}
