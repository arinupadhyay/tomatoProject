/**
 * What a deployment depends on: which settings the server refuses, NODE_ENV=staging, errors
 * without internals, and the first-admin command (npm run admin:create).
 * How to run it safely: see scripts/lib/isolatedStores.js. MongoDB is not needed.
 */
// Must stay first: it points the app at the test stores before any app module reads the env.
import {
  assertStoresClaimed,
  claimIsolatedStores,
  releaseIsolatedStores,
} from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { env, validatePaymentConfig, validateRoutingConfig, validateSecretsConfig } from '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { startServer } from './lib/serverProcess.js';

const RACE_ROUNDS = 5;
const secret = () => crypto.randomBytes(32).toString('hex');
const PASSWORD = `Pass ${crypto.randomBytes(9).toString('hex')}`;
const ADMIN = { email: 'First.Admin@example.com', phone: '+919800000001', name: 'First Admin' };
const databaseName = new URL(process.env.TEST_DATABASE_URL.trim()).pathname.slice(1);

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok ${passed} - ${name}`);
}

/** Runs the command as an operator would, with the password on standard input. */
function createAdmin({ args = {}, extra = [], input = PASSWORD, environment = {} } = {}) {
  const options = { ...ADMIN, 'confirm-database': databaseName, ...args };
  const argv = Object.entries(options).flatMap(([key, value]) => (value === undefined ? [] : [`--${key}`, value]));
  const script = fileURLToPath(new URL('./create-admin.js', import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...argv, ...extra], { env: { ...process.env, ...environment } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk));
    child.stdin.on('error', () => {}); // it may stop before reading the password
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
    child.stdin.end(input);
  });
}

async function runTests(prisma) {
  console.log('Startup');
  await test('unsafe settings are refused before anything is opened', async () => {
    const same = secret();
    const cases = [
      [{ NODE_ENV: 'staging', PAYMENT_PROVIDER: 'stripe' }, /Invalid PAYMENT_PROVIDER "stripe"/],
      [{ NODE_ENV: 'production', PAYMENT_PROVIDER: 'stripe' }, /Invalid PAYMENT_PROVIDER/],
      [{ NODE_ENV: 'staging', ROUTING_PROVIDER: 'osrm' }, /Invalid ROUTING_PROVIDER "osrm"/],
      [{ NODE_ENV: 'staging', JWT_ACCESS_SECRET: '', PAYMENT_WEBHOOK_SECRET: '' }, /JWT_ACCESS_SECRET, PAYMENT_WEBHOOK_SECRET/],
      [{ NODE_ENV: 'development', JWT_REFRESH_SECRET: '' }, /Missing required .*JWT_REFRESH_SECRET/],
      [{ NODE_ENV: 'staging', JWT_ACCESS_SECRET: same, JWT_REFRESH_SECRET: same }, /must be different/],
      [{ NODE_ENV: 'staging', JWT_ACCESS_SECRET: 'tooshort' }, /JWT_ACCESS_SECRET must be a random value/],
      [{ NODE_ENV: 'prod' }, /Invalid NODE_ENV "prod"/],
      // The safeguards that were there before.
      [{ NODE_ENV: 'production' }, /mock_gateway is forbidden in production/],
      [{ NODE_ENV: 'production', ROUTING_PROVIDER: '' }, /ROUTING_PROVIDER must be explicitly configured/],
    ];
    await Promise.all(
      cases.map(async ([settings, reason]) => {
        const server = await startServer({ REFUND_WORKER_ENABLED: 'false', ...settings });
        const code = await server.exited;
        assert.ok(code > 0, `${JSON.stringify(settings)} must stop the server`);
        assert.match(server.log(), reason);
        assert.doesNotMatch(server.log(), /Connected|running in/);
        assert.equal(server.log().includes(same) || server.log().includes('tooshort'), false, 'no secret is printed');
      }),
    );
  });
  await test('production still needs real routing and refuses evaluation mode', async () => {
    const good = {
      ...env, nodeEnv: 'staging', jwtAccessSecret: secret(), jwtRefreshSecret: secret(),
      paymentWebhookSecret: 'whsec_aiopen_r2_test', paymentProvider: 'mock_gateway', routingProvider: 'mock_routing',
    };
    for (const validate of [validateSecretsConfig, validatePaymentConfig, validateRoutingConfig]) validate(good);
    assert.throws(() => validateRoutingConfig({ ...good, nodeEnv: 'production' }), /mock_routing is forbidden/);
    assert.throws(() => validateRoutingConfig({ ...good, routingProvider: 'other' }), /Invalid ROUTING_PROVIDER/);
  });

  console.log('Errors');
  await test('responses never contain a stack trace, and internals only in development', async () => {
    const app = express();
    app.get('/', () => {
      throw new Error('connect mysql://root@10.0.0.5/secret_db');
    });
    app.use(errorHandler);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const [originalEnv, originalLog] = [env.nodeEnv, console.error];
    const logged = [];
    console.error = (...args) => logged.push(args.join(' '));
    try {
      for (const nodeEnv of ['development', 'test', 'staging', 'production']) {
        env.nodeEnv = nodeEnv;
        const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
        const body = await res.json();
        assert.equal(res.status, 500);
        assert.deepEqual(Object.keys(body), ['status', 'code', 'message']);
        if (['staging', 'production'].includes(nodeEnv)) assert.equal(body.message, 'Internal server error');
      }
      assert.match(logged.join('\n'), /at .*test-deployment\.js/, 'the server log keeps the stack');
    } finally {
      console.error = originalLog;
      env.nodeEnv = originalEnv;
      await new Promise((resolve) => server.close(resolve));
    }
  });

  console.log('First admin');
  const adminCount = () => prisma.userRole.count({ where: { role: 'ADMIN' } });
  await test('nothing is created without valid details, a confirmed database and a good password', async () => {
    const cases = [
      [{ args: { 'confirm-database': undefined } }, /not confirmed/],
      [{ args: { 'confirm-database': 'another_db' } }, /not confirmed/],
      [{ args: { email: 'not-an-email' } }, /email/i],
      [{ args: { phone: '123' } }, /phone/i],
      [{ args: { name: undefined } }, /name/i],
      [{ input: '' }, /at least 14/],
      [{ input: 'short-one' }, /at least 14/],
      [{ input: `${PASSWORD}\n${PASSWORD}\n` }, /only the password/],
      [{ extra: ['--password', PASSWORD] }, /can't be an option/],
      [{ environment: { DATABASE_URL: '' } }, /DATABASE_URL is missing/],
    ];
    await Promise.all(
      cases.map(async ([options, reason]) => {
        const { code, output } = await createAdmin(options);
        assert.equal(code, 1, output);
        assert.match(output, reason);
        assert.equal(output.includes(PASSWORD), false);
      }),
    );
    assert.equal(await prisma.user.count(), 0);
  });
  await test('an existing account is never promoted or changed', async () => {
    const user = await prisma.user.create({
      data: {
        email: ADMIN.email.toLowerCase(), phone: '+919800000002', fullName: 'Customer',
        passwordHash: 'unchanged', roles: { create: { role: 'CUSTOMER' } },
      },
    });
    for (const args of [{}, { email: 'other@example.com', phone: user.phone }]) {
      const { code, output } = await createAdmin({ args });
      assert.equal(code, 1);
      assert.match(output, /already exists/);
    }
    assert.deepEqual(await prisma.user.findMany(), [user]);
    assert.equal(await adminCount(), 0);
    await prisma.user.delete({ where: { id: user.id } });
  });
  await test('of simultaneous runs exactly one succeeds', async () => {
    for (let round = 0; round < RACE_ROUNDS; round += 1) {
      const results = await Promise.all(
        [1, 2, 3].map((n) => createAdmin({ args: { email: `a${n}@example.com`, phone: `+91980000001${n}` } })),
      );
      assert.equal(results.filter((r) => r.code === 0).length, 1, results.map((r) => r.output).join('\n'));
      assert.deepEqual([await adminCount(), await prisma.user.count()], [1, 1]);
      await prisma.user.deleteMany({});
    }
  });
  await test('the first admin can sign in on a staging server, and there is no second one', async () => {
    const { code, output } = await createAdmin({ input: `${PASSWORD}\r\n` }); // as PowerShell pipes it
    assert.equal(code, 0, output);
    const { password } = new URL(process.env.TEST_DATABASE_URL.trim());
    assert.equal(output.includes(PASSWORD) || (password && output.includes(`:${password}@`)), false);
    const saved = await prisma.user.findFirst({ include: { roles: true } });
    assert.match(saved.passwordHash, /^\$argon2id\$/);
    assert.deepEqual([saved.email, saved.roles.map((r) => r.role)], [ADMIN.email.toLowerCase(), ['ADMIN']]);

    const second = await createAdmin({ args: { email: 'second@example.com', phone: '+919800000009' } });
    assert.deepEqual([second.code, await adminCount()], [1, 1]);
    assert.match(second.output, /An admin already exists/);

    const server = await startServer({ NODE_ENV: 'staging', MONGODB_URI: '' });
    try {
      await server.ready();
      const post = (path, body) =>
        fetch(`${server.baseUrl}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      const login = await post('/api/auth/login', { email: ADMIN.email, password: PASSWORD, role: 'ADMIN' });
      assert.equal(login.status, 200);
      assert.equal((await post('/api/auth/login', { email: ADMIN.email, password: `${PASSWORD}x` })).status, 401);
      // No HTTP route creates admins.
      const registration = { email: 'x@example.com', phone: '+919800000003', fullName: 'Someone', password: PASSWORD, role: 'ADMIN' };
      assert.equal((await post('/api/auth/register', registration)).status, 400);
      assert.equal((await post('/api/admin/create', registration)).status, 404);
      assert.equal((await post('/api/eval/actors', {})).status, 404, 'evaluation mode is off by default');
      const malformed = await fetch(`${server.baseUrl}/api/riders/%E0%A4%A/offers`);
      assert.doesNotMatch(await malformed.text(), /node_modules|\bat /);
    } finally {
      assert.equal(await server.stop(), 0, server.log());
    }
  });
}

try {
  assert.equal(await connectMySQL(), true, 'MySQL must be connected');
  assert.equal(await connectRedis(), true, 'Redis must be connected');
  const prisma = getPrismaClient();
  const redis = getRedisClient();
  await claimIsolatedStores({ prisma, redis });
  try {
    await runTests(prisma);
  } finally {
    await assertStoresClaimed(redis);
    await prisma.user.deleteMany({});
    await releaseIsolatedStores(redis);
  }
  console.log(`SUCCESS: All ${passed} deployment tests passed.`);
} catch (err) {
  console.error('TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  await disconnectRedis();
  await disconnectMySQL();
}
