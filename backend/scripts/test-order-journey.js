/**
 * One order from evaluation actors to delivery, against the real server process.
 *
 * It starts src/server.js with its workers and talks to it only over HTTP. The database is read
 * directly only to wait for the dispatch worker and to double-check results.
 * How to run it safely: see scripts/lib/isolatedStores.js. All four variables there are needed.
 *
 * Simulated: the payment gateway and road routing (mock_gateway, mock_routing).
 */
// Must stay first: it points the app at the test stores before any app module reads the env.
import {
  assertStoresClaimed,
  claimIsolatedStores,
  connectScratchMongo,
  releaseIsolatedStores,
} from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';
import { computeDistanceMeters } from '../src/utils/orderPricing.js';

const OFFER_TIMEOUT_SEC = 5; // the shortest the app allows, so that an expiry can be watched
const NEAR = { lat: 26.7606, lng: 83.3732 };
const EVAL_SECRET = crypto.randomBytes(32).toString('hex');
const WEBHOOK_SECRET = crypto.randomBytes(32).toString('hex');

// Windows has no SIGTERM to catch: child.kill() ends the process at once. So the server gets this
// small preload, which turns a message from the test into the same event on every system.
const SHUTDOWN_ON_MESSAGE = "process.once('message', () => process.emit('SIGTERM', 'SIGTERM'));";

let baseUrl;
let passed = 0;

async function step(name, fn) {
  const detail = await fn();
  passed += 1;
  console.log(`  ok ${passed} - ${name}${detail ? ` (${detail})` : ''}`);
}

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, code: json.code, message: json.message, replayed: json.replayed, data: json.data };
}

const outcome = (res) => [res.status, res.code];

/** The data of a request that has to succeed. */
async function ok(method, path, options, status = 200) {
  const res = await api(method, path, options);
  assert.equal(res.status, status, `${method} ${path}: ${res.code} ${res.message}`);
  return res.data;
}

async function waitFor(check, message, timeoutMs = 15_000) {
  const giveUpAt = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > giveUpAt) assert.fail(`Timed out waiting: ${message}`);
    await sleep(100);
  }
}

function webhookHeaders(body, { at = Date.now(), secret = WEBHOOK_SECRET } = {}) {
  const t = Math.floor(at / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return { 'X-Signature': `t=${t},v1=${v1}` };
}

const sendWebhook = (body, headers = webhookHeaders(body)) =>
  api('POST', '/payments/webhook', { body, headers });

/** Collects the server-sent events of an order in the background. */
async function openStream(orderId, token) {
  const res = await fetch(`${baseUrl}/api/orders/${orderId}/track/stream`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  const events = [];
  const finished = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        const [, event, data] = /^event: (.+)\ndata: (.+)$/.exec(frame) ?? [];
        if (event) events.push({ event, data: JSON.parse(data) });
      }
    }
  })();
  finished.catch(() => {}); // reported by whoever awaits it
  return { events, finished };
}

async function startServer(mongoUri) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));

  const args = [
    '--import',
    `data:text/javascript,${encodeURIComponent(SHUTDOWN_ON_MESSAGE)}`,
    fileURLToPath(new URL('../src/server.js', import.meta.url)),
  ];
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      NODE_ENV: 'development', // workers don't start when it is test
      PORT: String(port),
      MONGODB_URI: mongoUri,
      JWT_ACCESS_SECRET: crypto.randomBytes(32).toString('hex'),
      JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
      PAYMENT_PROVIDER: 'mock_gateway',
      PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
      ROUTING_PROVIDER: 'mock_routing',
      AI_SUPPORT_PROVIDER: 'none',
      EVAL_MODE_ENABLED: 'true',
      EVAL_SECRET,
      DISPATCH_WORKER_ENABLED: 'true',
      ROUTING_WORKER_ENABLED: 'true',
      DISPATCH_OFFER_TIMEOUT_SEC: String(OFFER_TIMEOUT_SEC),
      DISPATCH_POLL_INTERVAL_MS: '500',
      ROUTING_JOB_POLL_INTERVAL_MS: '500',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  for (const output of [child.stdout, child.stderr]) output.on('data', (chunk) => (log += chunk));
  const exited = new Promise((resolve) => child.once('exit', resolve));
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    log: () => log,
    ready: () =>
      waitFor(async () => {
        assert.equal(child.exitCode, null, 'the server stopped');
        return (await fetch(`${baseUrl}/api/health`).catch(() => null))?.ok;
      }, 'the server to start'),
    async stop() {
      child.send('shutdown', () => {}); // fails only if the server has already stopped
      const force = setTimeout(() => child.kill('SIGKILL'), 12_000);
      const code = await exited;
      clearTimeout(force);
      return code;
    },
  };
}

async function runJourney(prisma) {
  const actorsRequest = { riders: 3, restaurants: 1, customers: 2, near: NEAR, rider_capacity: 1 };
  const requestActors = (secret) =>
    api('POST', '/eval/actors', { body: actorsRequest, headers: secret ? { 'X-Eval-Secret': secret } : {} });
  let kitchen;
  let buyer;
  let otherBuyer;
  let evalAdmin;
  let riders;
  let order;
  let stream;

  const placeOrder = (customer, { key = crypto.randomUUID(), paymentMethod = 'CASH_ON_DELIVERY', quantity = 1 } = {}) =>
    api('POST', '/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': key },
      body: {
        restaurantId: kitchen.id,
        deliveryAddressId: customer.deliveryAddressId,
        items: [{ menuItemId: kitchen.menu[0].id, quantity }],
        paymentMethod,
      },
    });
  const setStatus = (orderId, actor, status) =>
    api('POST', `/orders/${orderId}/status`, { token: actor.token, body: { status } });
  const answerOffer = (rider, offer, answer) =>
    api('POST', `/riders/${rider.id}/offers/${offer.id}/${answer}`, { token: rider.token });
  const track = async (orderId, actor) =>
    (await ok('GET', `/orders/${orderId}/track`, { token: actor.token })).tracking;
  const openOffer = (orderId) =>
    waitFor(
      () => prisma.deliveryOffer.findFirst({ where: { orderId, status: 'PENDING' } }),
      `an offer for order ${orderId}`,
    );
  const metersFromKitchen = ({ location }) =>
    computeDistanceMeters(kitchen.location.lat, kitchen.location.lng, location.lat, location.lng);
  async function moveRider(rider, { lat, lng }) {
    await ok('POST', `/riders/${rider.id}/location`, {
      token: rider.token,
      body: { latitude: lat, longitude: lng, speed: 20, timestamp: Date.now() },
    });
    rider.location = { lat, lng };
  }
  async function readyCashOrder(customer) {
    const placed = await placeOrder(customer);
    assert.equal(placed.status, 201, placed.message);
    assert.equal(placed.data.order.status, 'CONFIRMED');
    for (const status of ['PREPARING', 'READY_FOR_PICKUP']) {
      assert.equal((await setStatus(placed.data.order.id, kitchen, status)).status, 200);
    }
    return placed.data.order;
  }

  await step('evaluation actors are seeded once, and only with the secret', async () => {
    assert.deepEqual(outcome(await requestActors()), [401, 'INVALID_EVAL_SECRET']);
    const [first, second] = [await requestActors(EVAL_SECRET), await requestActors(EVAL_SECRET)];
    assert.deepEqual([first.status, second.status], [200, 200], first.message);
    const ids = ({ data }) =>
      [data.admin, ...data.riders, ...data.restaurants, ...data.customers].map((actor) => actor.id);
    assert.deepEqual(ids(second), ids(first));
    ({ admin: evalAdmin } = second.data);
    [kitchen] = second.data.restaurants;
    [buyer, otherBuyer] = second.data.customers;
    assert.ok(second.data.riders.every((r) => r.isVerified && r.availability === 'AVAILABLE' && r.capacity === 1));
    // The dispatcher asks the nearest rider first.
    riders = second.data.riders.sort((a, b) => metersFromKitchen(a) - metersFromKitchen(b));
    return `3 riders, ${kitchen.menu.length} dishes, 2 customers, 1 admin`;
  });

  await step('the returned tokens sign in the customer and the restaurant', async () => {
    for (const [actor, userId, role] of [[buyer, buyer.id, 'CUSTOMER'], [kitchen, kitchen.ownerId, 'RESTAURANT_OWNER']]) {
      const { user } = await ok('GET', '/auth/me', { token: actor.token });
      assert.deepEqual([user.id, user.roles], [userId, [role]]);
      await ok('POST', '/auth/refresh', { body: { refreshToken: actor.refreshToken } });
    }
    assert.equal((await api('GET', '/auth/me')).status, 401);
  });

  await step('the same idempotency key creates one order', async () => {
    const details = { key: crypto.randomUUID(), paymentMethod: 'UPI', quantity: 2 };
    const placed = await placeOrder(buyer, details);
    assert.equal(placed.status, 201, placed.message);
    order = placed.data.order;
    assert.equal(order.status, 'PENDING_PAYMENT');
    const repeat = await placeOrder(buyer, details);
    assert.deepEqual([repeat.status, repeat.replayed, repeat.data.order.id], [201, true, order.id]);
    assert.equal((await placeOrder(buyer, { ...details, quantity: 3 })).status, 409);
    assert.equal(await prisma.order.count(), 1);
    assert.deepEqual(outcome(await setStatus(order.id, kitchen, 'PREPARING')), [409, 'INVALID_ORDER_TRANSITION']);
    return `${order.orderNumber}, Rs ${order.totalAmount}`;
  });

  await step('a signed webhook confirms the payment exactly once', async () => {
    const payment = await ok('POST', '/payments/initiate', { token: buyer.token, body: { orderId: order.id } });
    const body = JSON.stringify({
      eventId: `evt_${crypto.randomUUID()}`,
      eventType: 'payment.captured',
      providerOrderId: payment.providerOrderId,
      providerPaymentId: `mock_pay_${crypto.randomUUID()}`,
      amountPaise: payment.amountPaise,
      currency: payment.currency,
    });
    const invalid = 'INVALID_WEBHOOK_SIGNATURE';
    const outOfTime = 'WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE';
    const signature = webhookHeaders(body)['X-Signature'];
    const refused = [
      [{}, invalid],
      [{ 'X-Signature': signature.replace(/^t=\d+,/, '') }, invalid],
      [{ 'X-Signature': signature.replace(/^t=\d+/, 't=soon') }, invalid],
      [webhookHeaders(body, { secret: 'wrong' }), invalid],
      [webhookHeaders(`${body} `), invalid],
      [webhookHeaders(body, { at: Date.now() - 3_600_000 }), outOfTime],
      [webhookHeaders(body, { at: Date.now() + 3_600_000 }), outOfTime],
    ];
    for (const [headers, code] of refused) {
      assert.deepEqual(outcome(await sendWebhook(body, headers)), [401, code]);
    }
    assert.equal((await prisma.order.findUnique({ where: { id: order.id } })).status, 'PENDING_PAYMENT');

    const confirmed = await sendWebhook(body);
    assert.deepEqual([confirmed.status, confirmed.replayed], [200, false], confirmed.message);
    assert.deepEqual([confirmed.data.order.status, confirmed.data.payment.status], ['CONFIRMED', 'CAPTURED']);
    const repeat = await sendWebhook(body);
    assert.deepEqual([repeat.status, repeat.replayed], [200, true]);
    const confirmations = { orderId: order.id, toStatus: 'CONFIRMED' };
    assert.equal(await prisma.orderStatusHistory.count({ where: confirmations }), 1);
  });

  await step('the restaurant prepares the order, and the ETA comes from the stored route', async () => {
    stream = await openStream(order.id, buyer.token);
    assert.equal((await setStatus(order.id, kitchen, 'PREPARING')).data.order.status, 'PREPARING');
    // The routing worker calculates the route in the background.
    const saved = await waitFor(async () => {
      const row = await prisma.order.findUnique({ where: { id: order.id } });
      return row.routeSource === 'MOCK_ROUTING' && row;
    }, 'the routing worker');
    const { eta, locationStatus } = await track(order.id, buyer);
    assert.deepEqual([eta.isAvailable, eta.isApproximate, locationStatus], [true, true, 'NO_RIDER']);
    return `route ${saved.routeDurationSeconds}s from ${saved.routeSource}`;
  });

  let offers;
  await step('ready orders go to the nearest rider, then on after a rejection and an expiry', async () => {
    assert.equal((await setStatus(order.id, kitchen, 'READY_FOR_PICKUP')).status, 200);
    offers = [];
    for (const [i, rider] of riders.entries()) {
      const offer = await openOffer(order.id);
      assert.equal(offer.riderProfileId, rider.id, `offer ${i + 1} goes to the next nearest rider`);
      offers.push(offer);
      const { offers: listed } = await ok('GET', `/riders/${rider.id}/offers`, { token: rider.token });
      assert.deepEqual(listed.map((o) => [o.id, o.isActionable]), [[offer.id, true]]);
      if (i === 0) assert.equal((await answerOffer(rider, offer, 'reject')).status, 200);
      if (i === 1) {
        await waitFor(
          async () => (await prisma.deliveryOffer.findUnique({ where: { id: offer.id } })).status === 'EXPIRED',
          'the unanswered offer to expire',
        );
      }
    }
    return `rejected, expired after ${OFFER_TIMEOUT_SEC}s, third offer open`;
  });

  const courier = riders[2];
  await step('simultaneous acceptance gives the order to exactly one rider', async () => {
    const others = riders.slice(0, 2);
    const results = await Promise.all([
      ...[1, 2, 3].map(() => answerOffer(courier, offers[2], 'accept')),
      ...others.map((rider, i) => answerOffer(rider, offers[i], 'accept')), // their own, closed offers
      ...others.map((rider) => answerOffer(rider, offers[2], 'accept')), // the courier's open offer
    ]);
    const [a, b, c, ...losers] = results;
    assert.deepEqual([a.status, b.status, c.status], [200, 200, 200]);
    assert.equal([a, b, c].filter((r) => !r.data.alreadyAccepted).length, 1);
    assert.deepEqual(losers.map(outcome), [
      [409, 'OFFER_NOT_PENDING'],
      [409, 'OFFER_EXPIRED'],
      [404, 'OFFER_NOT_FOUND'],
      [404, 'OFFER_NOT_FOUND'],
    ]);
    const assignments = await prisma.deliveryAssignment.findMany({ where: { orderId: order.id } });
    assert.deepEqual(assignments.map((x) => x.riderProfileId), [courier.id]);
    assert.equal((await prisma.riderProfile.findUnique({ where: { id: courier.id } })).activeOrderCount, 1);
  });

  let waitingOrder;
  await step('riders at capacity get no further offers', async () => {
    for (const [i, rider] of riders.slice(0, 2).entries()) {
      const next = await readyCashOrder(otherBuyer);
      const offer = await openOffer(next.id);
      assert.equal(offer.riderProfileId, rider.id, `order ${i + 2} goes to the nearest rider with room`);
      assert.equal((await answerOffer(rider, offer, 'accept')).status, 200);
    }
    waitingOrder = await readyCashOrder(otherBuyer);
    await waitFor(
      async () => (await prisma.order.findUnique({ where: { id: waitingOrder.id } })).status === 'SEARCHING_RIDER',
      'the search for a rider',
    );
    await sleep(2_000); // several dispatch passes
    assert.equal(await prisma.deliveryOffer.count({ where: { orderId: waitingOrder.id } }), 0);
    const profiles = await prisma.riderProfile.findMany();
    assert.ok(profiles.every((p) => p.activeOrderCount === 1 && p.maxCapacity === 1));
    return '3 riders with 1 delivery each, a 4th order waits';
  });

  await step('GPS updates reach the tracking endpoint and the event stream', async () => {
    const between = (part) => ({
      lat: Number((courier.location.lat + (kitchen.location.lat - courier.location.lat) * part).toFixed(6)),
      lng: Number((courier.location.lng + (kitchen.location.lng - courier.location.lng) * part).toFixed(6)),
    });
    const seen = () => stream.events.filter((e) => e.event === 'location').map((e) => e.data.location);
    for (const point of [between(0.4), between(1)]) {
      await moveRider(courier, point);
      const { location, locationStatus } = await track(order.id, buyer);
      assert.deepEqual([location.latitude, location.longitude, locationStatus], [point.lat, point.lng, 'FRESH']);
      await waitFor(() => seen().some((l) => l?.latitude === point.lat && l.longitude === point.lng), 'the event');
    }
    // Nobody else can follow the order or move this rider.
    assert.equal((await api('GET', `/orders/${order.id}/track`, { token: otherBuyer.token })).status, 403);
    const foreign = await api('POST', `/riders/${courier.id}/location`, {
      token: riders[0].token,
      body: { latitude: 0, longitude: 0 },
    });
    assert.equal(foreign.status, 403);
  });

  await step('after pickup the ETA matches the rider\'s position and the route', async () => {
    assert.deepEqual(outcome(await setStatus(order.id, courier, 'DELIVERED')), [409, 'INVALID_ORDER_TRANSITION']);
    assert.equal((await setStatus(order.id, courier, 'PICKED_UP')).data.order.status, 'PICKED_UP');
    const { eta, destination } = await waitFor(async () => {
      const tracking = await track(order.id, buyer);
      return tracking.eta.isAvailable && tracking;
    }, 'the live ETA');
    // The simulated route, worked out again: 1.3 x straight line at 22 km/h, 15% for traffic.
    const meters = computeDistanceMeters(
      courier.location.lat, courier.location.lng, destination.latitude, destination.longitude,
    );
    const expectedSec = ((meters * 1.3) / (22 / 3.6)) * 1.15;
    const actualSec = (Date.parse(eta.estimatedDeliveryAt) - Date.now()) / 1000;
    assert.ok(Math.abs(actualSec - expectedSec) < 10, `ETA ${actualSec}s, expected ${expectedSec}s`);
    assert.equal(eta.isApproximate, true);
    await waitFor(
      () => stream.events.some((e) => e.event === 'eta' && e.data.eta.estimatedDeliveryAt === eta.estimatedDeliveryAt),
      'the ETA event',
    );
    return `${meters} m left, about ${Math.round(actualSec)}s, ${eta.source}`;
  });

  const ask = async (message, customer = buyer) =>
    api('POST', '/support/ask', { token: customer.token, body: { message, orderId: order.id } });
  await step('support answers match the order while it is on its way', async () => {
    const where = (await ask('Where is my rider?')).data.support;
    assert.deepEqual([where.intent, where.order.status], ['RIDER_LOCATION', 'PICKED_UP']);
    const { location } = where.facts.riderLocation;
    assert.deepEqual([location.latitude, location.longitude], [courier.location.lat, courier.location.lng]);
    assert.ok(where.answer.includes(order.orderNumber));
    const paid = (await ask('Did my payment go through?')).data.support;
    assert.equal(paid.intent, 'PAYMENT');
    assert.ok(paid.answer.includes(Number(order.totalAmount).toFixed(2)), paid.answer);
    assert.equal((await ask('Where is my rider?', otherBuyer)).status, 403);
    return where.answer;
  });

  await step('the rider delivers, and the freed rider gets the waiting order', async () => {
    await moveRider(courier, buyer.location);
    assert.equal((await setStatus(order.id, courier, 'DELIVERED')).data.order.status, 'DELIVERED');
    assert.equal((await setStatus(order.id, courier, 'DELIVERED')).data.alreadyApplied, true);
    const offer = await openOffer(waitingOrder.id);
    assert.equal(offer.riderProfileId, courier.id);
    assert.equal((await answerOffer(courier, offer, 'accept')).status, 200);
  });

  await step('the event stream showed every change and ended with the delivery', async () => {
    await Promise.race([stream.finished, sleep(5_000).then(() => assert.fail('the stream stayed open'))]);
    assert.equal(stream.events[0].event, 'snapshot');
    const statuses = stream.events.filter((e) => e.event === 'status').map((e) => e.data.status);
    assert.deepEqual(statuses.slice(-3), ['RIDER_ASSIGNED', 'PICKED_UP', 'DELIVERED']);
    assert.deepEqual(stream.events.at(-1), {
      event: 'end',
      data: { orderId: order.id, reason: 'ORDER_DELIVERED' },
    });
    return statuses.join(', ');
  });

  await step('the customer reads the delivered order with its whole history', async () => {
    const { order: final } = await ok('GET', `/orders/${order.id}`, { token: buyer.token });
    assert.deepEqual([final.status, final.payments[0].status], ['DELIVERED', 'CAPTURED']);
    assert.ok(final.deliveredAt);
    assert.deepEqual(final.statusHistory.map((h) => h.toStatus).sort(), [
      'CONFIRMED', 'DELIVERED', 'PENDING_PAYMENT', 'PICKED_UP', 'PREPARING',
      'READY_FOR_PICKUP', 'RIDER_ASSIGNED', 'SEARCHING_RIDER',
    ]);
    assert.equal((await ok('GET', `/orders/${order.id}`, { token: evalAdmin.token })).order.status, 'DELIVERED');
    assert.equal((await api('GET', `/orders/${order.id}`, { token: otherBuyer.token })).status, 403);
  });

  await step('support reports the delivery', async () => {
    const { support } = (await ask('What is the status of my order?')).data;
    assert.deepEqual([support.intent, support.order.status], ['ORDER_STATUS', 'DELIVERED']);
    assert.match(support.answer, /delivered/i);
    return support.answer;
  });
}

/** Removes everything the run created. The database was empty when it was claimed. */
async function clearDatabase(prisma) {
  for (const model of [
    'refundRequest', 'idempotencyRecord', 'deliveryAssignment', 'deliveryOffer', 'payment',
    'order', 'riderProfile', 'restaurant', 'user',
  ]) {
    await prisma[model].deleteMany({});
  }
}

try {
  assert.equal(await connectMySQL(), true, 'MySQL must be connected');
  assert.equal(await connectRedis(), true, 'Redis must be connected');
  const prisma = getPrismaClient();
  const redis = getRedisClient();
  await claimIsolatedStores({ prisma, redis });
  const dropScratchMongo = await connectScratchMongo();
  const mongoUri = new URL(process.env.TEST_MONGODB_URI.trim());
  mongoUri.pathname = `/${mongoose.connection.name}`;

  const server = await startServer(mongoUri.href);
  let completed = false;
  try {
    await server.ready();
    await runJourney(prisma);
    completed = true;
  } finally {
    const exitCode = await server.stop();
    if (!completed) console.error(`Server output:\n${server.log()}`);
    await dropScratchMongo();
    await assertStoresClaimed(redis);
    await clearDatabase(prisma);
    await releaseIsolatedStores(redis);
    if (completed) assert.equal(exitCode, 0, 'the server must shut down cleanly');
  }
  console.log(`SUCCESS: All ${passed} order journey steps passed.`);
} catch (err) {
  console.error('TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  await disconnectRedis();
  await disconnectMySQL();
}
