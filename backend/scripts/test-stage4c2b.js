// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedDatabase } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import http from 'node:http';
import { computeMinSafeRoutingLeaseMs, validateRoutingConfig } from '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { createServerLifecycle } from '../src/server.js';
import { startRefundWorker } from '../src/services/refundWorker.service.js';
import { startRoutingWorker } from '../src/services/routingWorker.service.js';
import { repairMissingOrderEtas } from './repair-missing-order-etas.js';

function makeSilentLogger() {
  return {
    logs: [],
    warns: [],
    errors: [],
    log(m) { this.logs.push(m); },
    warn(m) { this.warns.push(m); },
    error(m) { this.errors.push(m); },
  };
}

function makeBaseConfig(overrides = {}) {
  return {
    nodeEnv: 'development',
    port: 0,
    jwtAccessSecret: 'test-access-secret',
    jwtRefreshSecret: 'test-refresh-secret',
    paymentWebhookSecret: 'test-webhook-secret',
    routingProvider: 'mock_routing',
    googleMapsApiKey: '',
    routingAttemptTimeoutMs: 2500,
    routingMaxInAttemptRetries: 1,
    routingJobPollIntervalMs: 3000,
    routingJobBatchSize: 10,
    routingJobLeaseMs: 30000,
    refundWorkerEnabled: true,
    refundWorkerIntervalMs: 5000,
    refundWorkerBatchSize: 10,
    routingWorkerEnabled: true,
    ...overrides,
  };
}

async function runUnitTests() {
  console.log('1. [UNIT] Lease/timeout configuration validation (bounds, NaN, Infinity, zero, negative)...');
  const defaultCheck = computeMinSafeRoutingLeaseMs({
    routingAttemptTimeoutMs: 2500,
    routingMaxInAttemptRetries: 1,
  });
  assert.equal(defaultCheck.attempts, 2);
  assert.equal(defaultCheck.retryBackoffMs, 200);
  assert.equal(defaultCheck.worstCaseAttemptMs, 5200);
  assert.equal(defaultCheck.minSafeLeaseMs, 7200);

  // Exact boundary equality MUST pass
  validateRoutingConfig(makeBaseConfig({ routingJobLeaseMs: 7200 }));

  // 1ms below boundary rejected
  assert.throws(
    () => validateRoutingConfig(makeBaseConfig({ routingJobLeaseMs: 7199 })),
    /Unsafe routing lease configuration.*7200ms/i,
  );

  // High timeout + retries exceeding 30s lease rejected
  assert.throws(
    () =>
      validateRoutingConfig(
        makeBaseConfig({
          nodeEnv: 'production',
          routingProvider: 'google_routes',
          googleMapsApiKey: 'dummy-non-secret-test-value',
          routingAttemptTimeoutMs: 10000,
          routingMaxInAttemptRetries: 3,
          routingJobLeaseMs: 30000,
        }),
      ),
    /Unsafe routing lease configuration/i,
  );

  // NaN, +Infinity, -Infinity, negative, zero timeout/lease rejected
  for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0]) {
    assert.throws(() => validateRoutingConfig(makeBaseConfig({ routingJobLeaseMs: badVal })), /ROUTING_JOB_LEASE_MS/);
    assert.throws(() => validateRoutingConfig(makeBaseConfig({ routingAttemptTimeoutMs: badVal })), /ROUTING_ATTEMPT_TIMEOUT_MS/);
  }
  // Invalid retry counts rejected
  for (const badRetries of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, '1']) {
    assert.throws(
      () => validateRoutingConfig(makeBaseConfig({ routingMaxInAttemptRetries: badRetries })),
      /ROUTING_MAX_IN_ATTEMPT_RETRIES/,
    );
  }

  console.log('2. [EXECUTABLE] MySQL startup failure aborts, starts no workers/HTTP, cleans up partial connects...');
  const cleanupEvents = [];
  let listenCalled = false;
  let refundStarted = false;
  let routingStarted = false;

  const failedMysqlLifecycle = createServerLifecycle({
    config: makeBaseConfig(),
    logger: makeSilentLogger(),
    logEnv: () => {},
    validatePayment: () => {},
    validateRouting: () => {},
    connectMongo: async () => { cleanupEvents.push('connect:mongo'); return true; },
    disconnectMongo: async () => { cleanupEvents.push('disconnect:mongo'); },
    connectMysql: async () => { cleanupEvents.push('connect:mysql'); return false; },
    disconnectMysql: async () => { cleanupEvents.push('disconnect:mysql'); },
    connectRedisFn: async () => { cleanupEvents.push('connect:redis'); return true; },
    disconnectRedisFn: async () => { cleanupEvents.push('disconnect:redis'); },
    startRefund: () => { refundStarted = true; return { stop: async () => {} }; },
    startRouting: () => { routingStarted = true; return { stop: async () => {} }; },
    expressApp: {
      listen: () => { listenCalled = true; return { close: (cb) => cb() }; },
    },
    exitFn: () => {},
  });

  await assert.rejects(() => failedMysqlLifecycle.startServer(), /Mandatory MySQL database failed to connect/);
  assert.equal(refundStarted, false, 'Refund worker must NOT start when MySQL fails');
  assert.equal(routingStarted, false, 'Routing worker must NOT start when MySQL fails');
  assert.equal(listenCalled, false, 'app.listen() must NOT be called when MySQL fails');
  assert.ok(cleanupEvents.includes('disconnect:mongo'), 'Partial MongoDB connection must be cleaned up');
  assert.ok(cleanupEvents.includes('disconnect:redis'), 'Partial Redis connection must be cleaned up');
  assert.ok(!cleanupEvents.includes('disconnect:mysql'), 'Failed MySQL must not be disconnected');

  console.log('3. [EXECUTABLE] Optional Redis & MongoDB unavailable -> deliberate degraded startup...');
  const degradedLogger = makeSilentLogger();
  const degradedLifecycle = createServerLifecycle({
    config: makeBaseConfig({ nodeEnv: 'test' }),
    logger: degradedLogger,
    logEnv: () => {},
    validatePayment: () => {},
    validateRouting: () => {},
    connectMongo: async () => false,
    disconnectMongo: async () => {},
    connectMysql: async () => true,
    disconnectMysql: async () => {},
    connectRedisFn: async () => { throw new Error('ECONNREFUSED'); },
    disconnectRedisFn: async () => {},
    startRefund: () => { throw new Error('Should not start in test mode'); },
    startRouting: () => { throw new Error('Should not start in test mode'); },
    expressApp: {
      listen: (_p, cb) => { cb(); return { close: (done) => done() }; },
    },
    exitFn: () => {},
  });

  const degradedRes = await degradedLifecycle.startServer();
  assert.equal(degradedRes.connectedState.mysql, true);
  assert.equal(degradedRes.connectedState.mongo, false);
  assert.equal(degradedRes.connectedState.redis, false);
  assert.ok(degradedLogger.warns.some((w) => w.includes('MongoDB') && w.includes('degraded mode')));
  assert.ok(degradedLogger.warns.some((w) => w.includes('Redis') && w.includes('503')));

  console.log('4. [EXECUTABLE] Shutdown order: HTTP close -> worker drain -> DB disconnect; repeated signals safe...');
  const order = [];
  let releaseWorkerDrain;
  const workerDrainGate = new Promise((resolve) => { releaseWorkerDrain = resolve; });
  const exitCodes = [];

  const shutdownLifecycle = createServerLifecycle({
    config: makeBaseConfig(),
    logger: makeSilentLogger(),
    logEnv: () => {},
    validatePayment: () => {},
    validateRouting: () => {},
    connectMongo: async () => true,
    disconnectMongo: async () => { order.push('disconnect:mongo'); },
    connectMysql: async () => true,
    disconnectMysql: async () => { order.push('disconnect:mysql'); },
    connectRedisFn: async () => true,
    disconnectRedisFn: async () => { order.push('disconnect:redis'); },
    startRefund: () => ({
      stop: async () => {
        order.push('refund:stop-start');
        order.push('refund:stop-done');
      },
    }),
    startRouting: () => ({
      stop: async () => {
        order.push('routing:stop-start');
        await workerDrainGate;
        order.push('routing:stop-done');
      },
    }),
    expressApp: {
      listen: (_p, cb) => {
        cb();
        return {
          close: (done) => {
            order.push('http:close-called');
            done();
          },
        };
      },
    },
    exitFn: (code) => { exitCodes.push(code); },
  });

  await shutdownLifecycle.startServer();

  // Trigger repeated shutdown signals while routing worker is draining
  const s1 = shutdownLifecycle.shutdown('SIGINT');
  const s2 = shutdownLifecycle.shutdown('SIGTERM');
  await new Promise((r) => setTimeout(r, 10));

  // Verify HTTP listener stopped accepting requests BEFORE routing drain finished
  assert.ok(order.includes('http:close-called'), 'HTTP server.close() must be called immediately');
  assert.ok(!order.includes('routing:stop-done'), 'Routing worker should still be draining');
  assert.ok(!order.includes('disconnect:mysql'), 'MySQL must not disconnect while routing worker drains');

  releaseWorkerDrain();
  await Promise.all([s1, s2]);

  assert.deepEqual(exitCodes, [0], 'Repeated shutdown signals must execute shutdown exactly once');
  assert.ok(order.indexOf('http:close-called') < order.indexOf('routing:stop-start'));
  assert.ok(order.indexOf('routing:stop-done') < order.indexOf('disconnect:mysql'));
  assert.ok(order.indexOf('routing:stop-done') < order.indexOf('disconnect:mongo'));
  assert.ok(order.indexOf('routing:stop-done') < order.indexOf('disconnect:redis'));

  console.log('5. [UNIT] Disabled worker & refundWorker/routingWorker clean start/stop...');
  let disabledRoutingStarted = false;
  const disabledLifecycle = createServerLifecycle({
    config: makeBaseConfig({ routingWorkerEnabled: false, refundWorkerEnabled: true }),
    logger: makeSilentLogger(),
    logEnv: () => {},
    validatePayment: () => {},
    validateRouting: () => {},
    connectMongo: async () => true,
    disconnectMongo: async () => {},
    connectMysql: async () => true,
    disconnectMysql: async () => {},
    connectRedisFn: async () => true,
    disconnectRedisFn: async () => {},
    startRefund: () => ({ stop: async () => {} }),
    startRouting: () => { disabledRoutingStarted = true; return { stop: async () => {} }; },
    expressApp: { listen: (_p, cb) => { cb(); return { close: (d) => d() }; } },
    exitFn: () => {},
  });
  await disabledLifecycle.startServer();
  assert.equal(disabledRoutingStarted, false);
  await disabledLifecycle.shutdown('SIGTERM');

  const routingW = startRoutingWorker({ intervalMs: 60_000, batchSize: 1 });
  assert.equal(routingW.isRunning(), true);
  await routingW.stop();
  assert.equal(routingW.isRunning(), false);

  const refundW = startRefundWorker({ intervalMs: 60_000, batchSize: 1 });
  assert.equal(refundW.isRunning(), true);
  await refundW.stop();
  assert.equal(refundW.isRunning(), false);

  console.log('6. [EXECUTABLE - INJECTED] Stage 4C.2D partial startup failure & guaranteed cleanup...');

  // 6a. Refund worker starts, routing worker throws -> stops refund worker, disconnects DBs once, preserves original error
  {
    const events = [];
    const logger = makeSilentLogger();
    const lc = createServerLifecycle({
      config: makeBaseConfig(),
      logger,
      logEnv: () => {},
      validatePayment: () => {},
      validateRouting: () => {},
      connectMongo: async () => true,
      disconnectMongo: async () => { events.push('disconnect:mongo'); },
      connectMysql: async () => true,
      disconnectMysql: async () => { events.push('disconnect:mysql'); throw new Error('cleanup mysql boom'); },
      connectRedisFn: async () => true,
      disconnectRedisFn: async () => { events.push('disconnect:redis'); },
      startRefund: () => ({ stop: async () => { events.push('stop:refund'); } }),
      startRouting: () => { throw new Error('routing worker init boom'); },
      expressApp: { listen: () => { throw new Error('should not call listen'); } },
      exitFn: () => { events.push('exit'); },
    });

    await assert.rejects(() => lc.startServer(), /routing worker init boom/);
    assert.deepEqual(events.filter((e) => e.startsWith('stop:')), ['stop:refund']);
    assert.ok(events.includes('disconnect:mongo'));
    assert.ok(events.includes('disconnect:mysql'));
    assert.ok(events.includes('disconnect:redis'));
    assert.ok(!events.includes('exit'), 'startup failure must not invoke shutdown exitFn');
    assert.ok(logger.errors.some((e) => e.includes('cleanup mysql boom')));

    // Calling shutdown afterwards must NOT re-stop or re-disconnect anything
    await lc.shutdown('SIGTERM');
    assert.equal(events.filter((e) => e === 'stop:refund').length, 1);
    assert.equal(events.filter((e) => e === 'disconnect:mongo').length, 1);
    assert.equal(events.filter((e) => e === 'disconnect:mysql').length, 1);
    assert.equal(events.filter((e) => e === 'disconnect:redis').length, 1);
  }

  // 6b. Routing worker starts, refund worker throws -> stops routing worker, disconnects DBs once
  {
    const events = [];
    const lc = createServerLifecycle({
      config: makeBaseConfig(),
      workerStartOrder: ['routing', 'refund'],
      logger: makeSilentLogger(),
      logEnv: () => {},
      validatePayment: () => {},
      validateRouting: () => {},
      connectMongo: async () => true,
      disconnectMongo: async () => { events.push('disconnect:mongo'); },
      connectMysql: async () => true,
      disconnectMysql: async () => { events.push('disconnect:mysql'); },
      connectRedisFn: async () => true,
      disconnectRedisFn: async () => { events.push('disconnect:redis'); },
      startRouting: () => ({ stop: async () => { events.push('stop:routing'); } }),
      startRefund: () => { throw new Error('refund worker init boom'); },
      expressApp: { listen: () => { throw new Error('should not call listen'); } },
      exitFn: () => {},
    });

    await assert.rejects(() => lc.startServer(), /refund worker init boom/);
    assert.deepEqual(events.filter((e) => e.startsWith('stop:')), ['stop:routing']);
    assert.ok(events.includes('disconnect:mongo'));
    assert.ok(events.includes('disconnect:mysql'));
    assert.ok(events.includes('disconnect:redis'));
  }

  // 6c. HTTP listener emits async EADDRINUSE after workers started -> stops both workers, disconnects DBs
  {
    const events = [];
    const fakeEmitter = new EventEmitter();
    fakeEmitter.listening = false;
    fakeEmitter.close = (cb) => { events.push('http:close'); cb(); };

    const lc = createServerLifecycle({
      config: makeBaseConfig(),
      logger: makeSilentLogger(),
      logEnv: () => {},
      validatePayment: () => {},
      validateRouting: () => {},
      connectMongo: async () => true,
      disconnectMongo: async () => { events.push('disconnect:mongo'); },
      connectMysql: async () => true,
      disconnectMysql: async () => { events.push('disconnect:mysql'); },
      connectRedisFn: async () => true,
      disconnectRedisFn: async () => { events.push('disconnect:redis'); },
      startRefund: () => ({ stop: async () => { events.push('stop:refund'); } }),
      startRouting: () => ({ stop: async () => { events.push('stop:routing'); } }),
      expressApp: {
        listen: () => {
          setImmediate(() => {
            const err = new Error('listen EADDRINUSE: address already in use');
            err.code = 'EADDRINUSE';
            fakeEmitter.emit('error', err);
          });
          return fakeEmitter;
        },
      },
      exitFn: () => {},
    });

    await assert.rejects(() => lc.startServer(), /EADDRINUSE/);
    assert.ok(events.includes('stop:refund'));
    assert.ok(events.includes('stop:routing'));
    assert.ok(events.includes('disconnect:mongo'));
    assert.ok(events.includes('disconnect:mysql'));
    assert.ok(events.includes('disconnect:redis'));
  }

  // 6d. Synchronous expressApp.listen() failure -> stops both workers, disconnects DBs
  {
    const events = [];
    const lc = createServerLifecycle({
      config: makeBaseConfig(),
      logger: makeSilentLogger(),
      logEnv: () => {},
      validatePayment: () => {},
      validateRouting: () => {},
      connectMongo: async () => true,
      disconnectMongo: async () => { events.push('disconnect:mongo'); },
      connectMysql: async () => true,
      disconnectMysql: async () => { events.push('disconnect:mysql'); },
      connectRedisFn: async () => true,
      disconnectRedisFn: async () => { events.push('disconnect:redis'); },
      startRefund: () => ({ stop: async () => { events.push('stop:refund'); } }),
      startRouting: () => ({ stop: async () => { events.push('stop:routing'); } }),
      expressApp: {
        listen: () => { throw new Error('sync listen boom'); },
      },
      exitFn: () => {},
    });

    await assert.rejects(() => lc.startServer(), /sync listen boom/);
    assert.ok(events.includes('stop:refund'));
    assert.ok(events.includes('stop:routing'));
    assert.ok(events.includes('disconnect:mongo'));
    assert.ok(events.includes('disconnect:mysql'));
    assert.ok(events.includes('disconnect:redis'));
  }

  // 6e. server.close() rejects, but all infrastructure disconnects still run & exit(1)
  {
    const events = [];
    const exitCodes = [];
    const logger = makeSilentLogger();
    const lc = createServerLifecycle({
      config: makeBaseConfig(),
      logger,
      logEnv: () => {},
      validatePayment: () => {},
      validateRouting: () => {},
      connectMongo: async () => true,
      disconnectMongo: async () => { events.push('disconnect:mongo'); },
      connectMysql: async () => true,
      disconnectMysql: async () => { events.push('disconnect:mysql'); },
      connectRedisFn: async () => true,
      disconnectRedisFn: async () => { events.push('disconnect:redis'); },
      startRefund: () => ({ stop: async () => { events.push('stop:refund'); } }),
      startRouting: () => ({ stop: async () => { events.push('stop:routing'); } }),
      expressApp: {
        listen: (_p, cb) => {
          cb();
          return {
            close: (done) => { events.push('http:close'); done(new Error('server close boom')); },
            closeIdleConnections: () => { events.push('http:closeIdle'); },
          };
        },
      },
      exitFn: (code) => { exitCodes.push(code); },
    });

    await lc.startServer();
    await lc.shutdown('SIGTERM');
    assert.ok(events.includes('http:close'));
    assert.ok(events.includes('http:closeIdle'));
    assert.ok(events.includes('stop:refund'));
    assert.ok(events.includes('stop:routing'));
    assert.ok(events.includes('disconnect:mongo'));
    assert.ok(events.includes('disconnect:mysql'));
    assert.ok(events.includes('disconnect:redis'));
    assert.deepEqual(exitCodes, [1]);
    assert.ok(logger.errors.some((e) => e.includes('server close boom')));
  }

  // 6f. One worker stop rejects while the other succeeds; all DBs disconnect
  {
    const events = [];
    const exitCodes = [];
    const logger = makeSilentLogger();
    const lc = createServerLifecycle({
      config: makeBaseConfig(),
      logger,
      logEnv: () => {},
      validatePayment: () => {},
      validateRouting: () => {},
      connectMongo: async () => true,
      disconnectMongo: async () => { events.push('disconnect:mongo'); },
      connectMysql: async () => true,
      disconnectMysql: async () => { events.push('disconnect:mysql'); },
      connectRedisFn: async () => true,
      disconnectRedisFn: async () => { events.push('disconnect:redis'); },
      startRefund: () => ({ stop: async () => { events.push('stop:refund'); throw new Error('refund stop boom'); } }),
      startRouting: () => ({ stop: async () => { events.push('stop:routing'); } }),
      expressApp: { listen: (_p, cb) => { cb(); return { close: (d) => d() }; } },
      exitFn: (code) => { exitCodes.push(code); },
    });

    await lc.startServer();
    await lc.shutdown('SIGTERM');
    assert.ok(events.includes('stop:refund'));
    assert.ok(events.includes('stop:routing'));
    assert.ok(events.includes('disconnect:mongo'));
    assert.ok(events.includes('disconnect:mysql'));
    assert.ok(events.includes('disconnect:redis'));
    assert.deepEqual(exitCodes, [1]);
    assert.ok(logger.errors.some((e) => e.includes('refund stop boom')));
  }

  // 6g. Both worker stops reject; all DBs still disconnect independently
  {
    const events = [];
    const exitCodes = [];
    const logger = makeSilentLogger();
    const lc = createServerLifecycle({
      config: makeBaseConfig(),
      logger,
      logEnv: () => {},
      validatePayment: () => {},
      validateRouting: () => {},
      connectMongo: async () => true,
      disconnectMongo: async () => { events.push('disconnect:mongo'); },
      connectMysql: async () => true,
      disconnectMysql: async () => { events.push('disconnect:mysql'); },
      connectRedisFn: async () => true,
      disconnectRedisFn: async () => { events.push('disconnect:redis'); },
      startRefund: () => ({ stop: async () => { events.push('stop:refund'); throw new Error('refund boom'); } }),
      startRouting: () => ({ stop: async () => { events.push('stop:routing'); throw new Error('routing boom'); } }),
      expressApp: { listen: (_p, cb) => { cb(); return { close: (d) => d() }; } },
      exitFn: (code) => { exitCodes.push(code); },
    });

    await lc.startServer();
    await lc.shutdown('SIGINT');
    assert.ok(events.includes('stop:refund'));
    assert.ok(events.includes('stop:routing'));
    assert.ok(events.includes('disconnect:mongo'));
    assert.ok(events.includes('disconnect:mysql'));
    assert.ok(events.includes('disconnect:redis'));
    assert.deepEqual(exitCodes, [1]);
    assert.ok(logger.errors.some((e) => e.includes('refund boom')));
    assert.ok(logger.errors.some((e) => e.includes('routing boom')));
  }

  // 6h & 6i. Real Node.js HTTP server: idle keep-alive socket closes immediately, active request finishes before DB disconnect
  {
    let releaseActiveReq;
    const activeReqGate = new Promise((resolve) => { releaseActiveReq = resolve; });
    const events = [];
    const exitCodes = [];
    let activeReqStartedResolve;
    const activeReqStarted = new Promise((resolve) => { activeReqStartedResolve = resolve; });

    const realHttpApp = {
      listen: (_port, cb) => {
        const srv = http.createServer(async (req, res) => {
          if (req.url === '/slow') {
            events.push('req:slow-start');
            activeReqStartedResolve();
            await activeReqGate;
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('ok-slow');
            events.push('req:slow-end');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
          res.end('ok-idle');
        });
        srv.listen(0, '127.0.0.1', cb);
        return srv;
      },
    };

    const lc = createServerLifecycle({
      config: makeBaseConfig({ nodeEnv: 'test', port: 0 }),
      expressApp: realHttpApp,
      logger: makeSilentLogger(),
      logEnv: () => {},
      validatePayment: () => {},
      validateRouting: () => {},
      connectMongo: async () => true,
      disconnectMongo: async () => { events.push('disconnect:mongo'); },
      connectMysql: async () => true,
      disconnectMysql: async () => { events.push('disconnect:mysql'); },
      connectRedisFn: async () => true,
      disconnectRedisFn: async () => { events.push('disconnect:redis'); },
      exitFn: (code) => { exitCodes.push(code); },
      shutdownTimeoutMs: 5000,
    });

    const started = await lc.startServer();
    const { port } = started.server.address();
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });

    try {
      // Establish an idle keep-alive connection first
      const idleBody = await new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/idle', agent }, (res) => {
          let data = '';
          res.on('data', (c) => { data += c; });
          res.on('end', () => resolve(data));
        });
        req.on('error', reject);
      });
      assert.equal(idleBody, 'ok-idle');

      // Start an active slow HTTP request
      const slowReqPromise = new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/slow', agent }, (res) => {
          let data = '';
          res.on('data', (c) => { data += c; });
          res.on('end', () => resolve(data));
        });
        req.on('error', reject);
      });

      await activeReqStarted;

      // Trigger shutdown while slow request is still active & idle socket exists
      const shutdownDone = lc.shutdown('SIGTERM');
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(!events.includes('disconnect:mysql'), 'MySQL must remain connected while active HTTP request runs');

      // Finish the active slow request; idle keep-alive socket must NOT hang shutdown
      releaseActiveReq();
      const slowBody = await slowReqPromise;
      assert.equal(slowBody, 'ok-slow');

      await shutdownDone;
      assert.deepEqual(exitCodes, [0]);
      assert.ok(events.indexOf('req:slow-end') < events.indexOf('disconnect:mysql'));
    } finally {
      agent.destroy();
    }
  }
}

async function runIntegrationTests() {
  console.log('7. [INTEGRATION - MYSQL] Operational repair script tests...');
  const ok = await connectMySQL();
  assert.equal(ok, true, 'MySQL must be connected');
  await claimIsolatedDatabase(getPrismaClient());
  const prisma = getPrismaClient();
  const suffix = crypto.randomBytes(4).toString('hex');

  const user = await prisma.user.create({
    data: {
      email: `rep-test-${suffix}@example.com`,
      phone: `+9197${Math.floor(10000000 + Math.random() * 89999999)}`,
      fullName: 'Repair Test User',
      passwordHash: 'hash',
    },
  });
  const restaurant = await prisma.restaurant.create({
    data: {
      name: `Repair Kitchen ${suffix}`,
      slug: `repair-kitchen-${suffix}`,
      addressLine: '10 MG Road',
      city: 'Bengaluru',
      latitude: 12.9716,
      longitude: 77.5946,
      avgPrepTimeMin: 20,
      isOpen: true,
      isActive: true,
      verificationStatus: 'APPROVED',
      catalogSyncStatus: 'SYNCED',
    },
  });

  async function createOrder({ tag, status, deliveryLat = 12.9352, deliveryLng = 77.6245, version = 1 }) {
    return prisma.order.create({
      data: {
        orderNumber: `REP-${tag}-${suffix.toUpperCase()}`,
        customerId: user.id,
        restaurantId: restaurant.id,
        deliveryAddressSnapshot: '20 Indiranagar',
        deliveryLat,
        deliveryLng,
        status,
        subtotalAmount: '150.00',
        deliveryFee: '25.00',
        platformFee: '5.00',
        taxAmount: '7.50',
        discountAmount: '0.00',
        totalAmount: '187.50',
        version,
      },
    });
  }

  try {
    const eligible = await createOrder({ tag: 'ELIG', status: 'CONFIRMED', version: 2 });
    const pending = await createOrder({ tag: 'PEND', status: 'PENDING_PAYMENT' });
    const cancelled = await createOrder({ tag: 'CANC', status: 'CANCELLED' });
    const delivered = await createOrder({ tag: 'DELV', status: 'DELIVERED' });
    const badCoord = await createOrder({ tag: 'BADC', status: 'CONFIRMED', deliveryLat: 99.0 });

    const scopedOrderIds = [eligible.id, pending.id, cancelled.id, delivered.id, badCoord.id];

    const dryRes = await repairMissingOrderEtas({
      prismaClient: prisma,
      dryRun: true,
      batchSize: 2,
      orderIds: scopedOrderIds,
      logger: makeSilentLogger(),
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.initialized, 1);
    assert.equal(dryRes.invalidCoordinates.length, 1);
    assert.equal(dryRes.invalidCoordinates[0].orderId, badCoord.id);

    const eligAfterDry = await prisma.order.findUnique({ where: { id: eligible.id } });
    assert.equal(eligAfterDry.initialEstimatedDeliveryAt, null);
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: eligible.id } }), 0);

    const applyRes = await repairMissingOrderEtas({
      prismaClient: prisma,
      dryRun: false,
      batchSize: 2,
      orderIds: scopedOrderIds,
      logger: makeSilentLogger(),
    });
    assert.equal(applyRes.initialized, 1);
    assert.equal(applyRes.invalidCoordinates.length, 1);
    assert.equal(applyRes.invalidCoordinates[0].orderId, badCoord.id);
    assert.equal(applyRes.failures.length, 0);

    const eligAfter = await prisma.order.findUnique({ where: { id: eligible.id } });
    assert.ok(eligAfter.initialEstimatedDeliveryAt);
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: eligible.id } }), 1);
    assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: eligible.id } }), 1);

    for (const o of [pending, cancelled, delivered, badCoord]) {
      const check = await prisma.order.findUnique({ where: { id: o.id } });
      assert.equal(check.initialEstimatedDeliveryAt, null);
      assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: o.id } }), 0);
      assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: o.id } }), 0);
    }

    const secondRes = await repairMissingOrderEtas({
      prismaClient: prisma,
      dryRun: false,
      batchSize: 2,
      orderIds: scopedOrderIds,
      logger: makeSilentLogger(),
    });
    assert.equal(secondRes.initialized, 0);
    assert.equal(secondRes.invalidCoordinates.length, 1);

    const eligFinal = await prisma.order.findUnique({ where: { id: eligible.id } });
    assert.equal(
      eligFinal.initialEstimatedDeliveryAt.toISOString(),
      eligAfter.initialEstimatedDeliveryAt.toISOString(),
    );
    assert.equal(await prisma.orderEtaHistory.count({ where: { orderId: eligible.id } }), 1);
    assert.equal(await prisma.orderRoutingJob.count({ where: { orderId: eligible.id } }), 1);

    console.log('\nPASS: All Stage 4C.2C startup, shutdown, config & recovery tests passed.');
  } finally {
    await prisma.order.deleteMany({ where: { customerId: user.id } });
    await prisma.restaurant.delete({ where: { id: restaurant.id } });
    await prisma.user.delete({ where: { id: user.id } });
    await disconnectMySQL();
  }
}

runUnitTests()
  .then(runIntegrationTests)
  .catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
  });
