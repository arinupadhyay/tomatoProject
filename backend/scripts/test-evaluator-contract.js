/**
 * The internship brief's contract, literally: its paths, bodies, headers, names and webhook secret,
 * against the real server process started the way the evaluation deployment is (NODE_ENV=staging).
 *
 * Requests here only use what the brief shows. The two bodies it doesn't show, for creating an
 * order and for a rider's position, are this project's own.
 * How to run it safely: see scripts/lib/isolatedStores.js. All four variables there are needed.
 */
// Must stay first: it points the app at the test stores before any app module reads the env.
import {
  assertStoresClaimed,
  claimIsolatedStores,
  connectScratchMongo,
  releaseIsolatedStores,
} from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';
import { startServer, waitFor } from './lib/serverProcess.js';

// Published in the brief for its tests. Never use it with real customers.
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
const ACTORS_REQUEST =
  '{"riders": 3, "restaurants": 2, "customers": 4, "near": {"lat": 26.7606, "lng": 83.3732}, "rider_capacity": 2}';

let baseUrl;
let passed = 0;

async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ok ${passed} - ${name}`);
}

/** Sends exactly this body and returns the whole response body, without unwrapping anything. */
async function call(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const unixNow = () => Math.floor(Date.now() / 1000);
/** t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")> */
function signature(rawBody, { t = unixNow(), secret = WEBHOOK_SECRET } = {}) {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}
const paymentSucceeded = (orderId, amount, id = `evt_${crypto.randomUUID()}`) =>
  JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: orderId, amount } });
const sendWebhook = (body, header = signature(body)) =>
  call('POST', '/api/payments/webhook', { body, headers: header ? { 'X-Signature': header } : {} });

async function runTests(prisma) {
  let actors;
  let details;

  const orderBody = (customer) => ({
    restaurantId: details.restaurants[0].id,
    deliveryAddressId: details.customers.find((c) => c.id === customer.id).deliveryAddressId,
    items: [{ menuItemId: details.restaurants[0].menu[0].id, quantity: 1 }],
    paymentMethod: 'UPI',
  });
  async function placeOrder(customer = actors.customers[0], key = crypto.randomUUID()) {
    const { status, json } = await call('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': key },
      body: orderBody(customer),
    });
    assert.equal(status, 201, JSON.stringify(json));
    return json;
  }
  const readOrder = async (id, token = actors.customers[0].token) =>
    (await call('GET', `/api/orders/${id}`, { token })).json;
  const setStatus = (id, actor, status) =>
    call('POST', `/api/orders/${id}/status`, { token: actor.token, body: { status } });
  const paymentOf = (orderId) => prisma.payment.findFirst({ where: { orderId } });
  async function assertUnpaid(orderId) {
    assert.equal((await paymentOf(orderId)).status, 'PENDING');
    const refused = await setStatus(orderId, actors.restaurants[0], 'ACCEPTED');
    assert.deepEqual([refused.status, refused.json.code], [409, 'INVALID_ORDER_TRANSITION']);
    assert.equal((await readOrder(orderId)).status, 'PLACED');
  }

  console.log('POST /api/eval/actors');
  await test('the brief\'s request, without any extra header, returns exactly its fields', async () => {
    const { status, json } = await call('POST', '/api/eval/actors', { body: ACTORS_REQUEST });
    assert.equal(status, 200, JSON.stringify(json));
    assert.deepEqual([json.riders.length, json.restaurants.length, json.customers.length], [3, 2, 4]);
    for (const rider of json.riders) {
      assert.deepEqual(Object.keys(rider), ['id', 'token', 'capacity']);
      assert.equal(rider.capacity, 2);
    }
    for (const actor of [...json.restaurants, ...json.customers]) {
      assert.deepEqual(Object.keys(actor), ['id', 'token']);
    }
    for (const actor of [...json.riders, ...json.restaurants, ...json.customers]) {
      assert.deepEqual([typeof actor.id, typeof actor.token], ['string', 'string']);
      assert.equal((await call('GET', '/api/auth/me', { token: actor.token })).status, 200);
    }
    actors = json;
    details = json.data;
  });
  await test('no admin is created or returned without the evaluation secret', async () => {
    assert.equal(JSON.stringify(details).includes('ADMIN'), false);
    assert.equal(await prisma.userRole.count({ where: { role: 'ADMIN' } }), 0);
  });

  console.log('Order JSON');
  await test('creating, repeating and reading an order give id, status and total', async () => {
    const [customer] = actors.customers;
    const key = crypto.randomUUID();
    const [placed, repeated] = [await placeOrder(customer, key), await placeOrder(customer, key)];
    for (const order of [placed, repeated, await readOrder(placed.id)]) {
      assert.deepEqual([order.id, order.status], [placed.id, 'PLACED']);
      assert.equal(typeof order.total, 'number');
      assert.equal(order.total.toFixed(2), order.data.order.totalAmount);
    }
    assert.ok(placed.total > 0);
    assert.equal(await prisma.order.count(), 1);
  });
  await test('an order can be placed with only the IDs the brief gives, in its spelling', async () => {
    const [, customer] = actors.customers;
    const [restaurant] = actors.restaurants;
    // As a client that only knows the two IDs would find a dish.
    const menu = await call('GET', `/api/discover/restaurants/${restaurant.id}/menu`);
    assert.equal(menu.status, 200, JSON.stringify(menu.json));
    const dishId = details.restaurants[0].menu[0].id;
    assert.ok(JSON.stringify(menu.json).includes(dishId));
    const key = crypto.randomUUID();
    const send = (body, headers = { 'Idempotency-Key': key }) =>
      call('POST', '/api/orders', { token: customer.token, headers, body });
    const body = { restaurant_id: restaurant.id, items: [{ menu_item_id: dishId, quantity: 1 }] };
    const placed = await send(body);
    assert.deepEqual([placed.status, placed.json.status], [201, 'PLACED'], JSON.stringify(placed.json));
    const { order } = placed.json.data;
    assert.equal(order.deliveryAddressId, details.customers[1].deliveryAddressId);
    assert.deepEqual([order.status, (await paymentOf(order.id)).method], ['PENDING_PAYMENT', 'UPI']);
    assert.equal((await send(body)).json.id, order.id, 'a retry gets the same order');
    const changed = await send({ ...body, items: [{ menu_item_id: dishId, quantity: 2 }] });
    assert.deepEqual([changed.status, changed.json.code], [409, 'IDEMPOTENCY_KEY_MISMATCH']);
    for (const incomplete of [{ ...body, items: [] }, { items: body.items }, { ...body, delivery_address_id: 'x' }]) {
      assert.equal((await send(incomplete, { 'Idempotency-Key': crypto.randomUUID() })).status, 400);
    }
    assert.equal(await prisma.order.count({ where: { customerId: customer.id } }), 1);
    await prisma.payment.deleteMany({ where: { orderId: order.id } });
    await prisma.order.delete({ where: { id: order.id } });
  });
  await test('without an Idempotency-Key no order is created', async () => {
    const [customer] = actors.customers;
    const res = await call('POST', '/api/orders', { token: customer.token, body: orderBody(customer) });
    assert.deepEqual([res.status, res.json.code], [400, 'IDEMPOTENCY_KEY_REQUIRED']);
    assert.equal(await prisma.order.count(), 1);
  });

  console.log('POST /api/payments/webhook');
  await test('payment.succeeded confirms the payment, and only then can the order be accepted', async () => {
    const order = await placeOrder();
    await assertUnpaid(order.id);
    const { status, json } = await sendWebhook(paymentSucceeded(order.id, order.total));
    assert.deepEqual([status, json.replayed, json.data.ignored], [200, false, false], JSON.stringify(json));
    assert.equal((await paymentOf(order.id)).status, 'CAPTURED');
    assert.equal((await readOrder(order.id)).data.order.status, 'CONFIRMED');
    const accepted = await setStatus(order.id, actors.restaurants[0], 'ACCEPTED');
    assert.deepEqual([accepted.status, accepted.json.status], [200, 'ACCEPTED']);
    assert.deepEqual([accepted.json.id, accepted.json.total], [order.id, order.total]);
  });
  await test('the amount may be in rupees or in paise, but has to be the order\'s', async () => {
    const order = await placeOrder();
    const paise = Math.round(order.total * 100);
    for (const wrong of [order.total + 1, paise - 1, 0, -order.total, 'free']) {
      const res = await sendWebhook(paymentSucceeded(order.id, wrong));
      assert.deepEqual([res.status, res.json.code], [400, 'PAYMENT_AMOUNT_MISMATCH'], String(wrong));
    }
    await assertUnpaid(order.id);
    assert.equal((await sendWebhook(paymentSucceeded(order.id, paise))).status, 200);
    assert.equal((await paymentOf(order.id)).status, 'CAPTURED');
    const other = await placeOrder();
    assert.equal((await sendWebhook(paymentSucceeded(other.id, other.total.toFixed(2)))).status, 200);
  });
  await test('forged, unsigned and altered events are refused and change nothing', async () => {
    const order = await placeOrder();
    const body = paymentSucceeded(order.id, order.total);
    const t = unixNow();
    const digest = (text) => crypto.createHmac('sha256', WEBHOOK_SECRET).update(text).digest('hex');
    const forged = [
      null,
      signature(body, { secret: 'guess' }),
      signature(paymentSucceeded(order.id, 1)),
      signature(`${body} `),
      signature(body).replace(/^t=\d+/, `t=${t + 5}`),
      `t=${t},v1=${digest(body)}`, // the body alone, without the time
      `t=${t},v1=${digest(`${t}${body}`)}`, // without the dot
      `t=${t},v1=${'0'.repeat(64)}`,
      `t=${t}`,
      digest(`${t}.${body}`),
    ];
    for (const header of forged) {
      const res = await sendWebhook(body, header);
      assert.deepEqual([res.status, res.json.code], [401, 'INVALID_WEBHOOK_SIGNATURE'], String(header));
    }
    await assertUnpaid(order.id);
  });
  await test('a captured event replayed later is refused, before or after it was used', async () => {
    const order = await placeOrder();
    const body = paymentSucceeded(order.id, order.total);
    for (const t of [unixNow() - 3600, unixNow() - 310, unixNow() + 310]) {
      const res = await sendWebhook(body, signature(body, { t }));
      assert.deepEqual([res.status, res.json.code], [401, 'WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE']);
    }
    await assertUnpaid(order.id);
    assert.equal((await sendWebhook(body)).status, 200);
    assert.equal((await sendWebhook(body, signature(body, { t: unixNow() - 310 }))).status, 401);
  });
  await test('duplicates, also simultaneous ones, are applied once', async () => {
    const order = await placeOrder();
    const body = paymentSucceeded(order.id, order.total);
    const header = signature(body);
    const together = await Promise.all(Array.from({ length: 5 }, () => sendWebhook(body, header)));
    for (const res of together) {
      assert.ok(res.status === 200 || res.json.code === 'REQUEST_IN_PROGRESS', JSON.stringify(res));
    }
    assert.equal(together.filter((r) => r.status === 200 && !r.json.replayed).length, 1);
    const again = await sendWebhook(body, header);
    assert.deepEqual([again.status, again.json.replayed], [200, true]);
    // The same event ID with other content, and another event for the same payment.
    const reused = paymentSucceeded(order.id, order.total + 1, JSON.parse(body).id);
    assert.equal((await sendWebhook(reused)).json.code, 'IDEMPOTENCY_KEY_MISMATCH');
    assert.equal((await sendWebhook(paymentSucceeded(order.id, order.total))).json.data.ignored, true);
    const history = await prisma.orderStatusHistory.count({ where: { orderId: order.id, toStatus: 'CONFIRMED' } });
    assert.deepEqual([history, await prisma.payment.count({ where: { orderId: order.id } })], [1, 1]);
  });
  await test('unknown orders and incomplete events are refused', async () => {
    const unknown = await sendWebhook(paymentSucceeded(crypto.randomUUID(), 100));
    assert.deepEqual([unknown.status, unknown.json.code], [404, 'PAYMENT_NOT_FOUND']);
    for (const event of [{ type: 'payment.succeeded' }, { id: 'evt_1', type: 'payment.succeeded', data: {} }]) {
      const res = await sendWebhook(JSON.stringify(event));
      assert.deepEqual([res.status, res.json.code], [400, 'INVALID_WEBHOOK_PAYLOAD']);
    }
  });
  await test('an order paid this way is refunded when the restaurant cancels it', async () => {
    const order = await placeOrder();
    assert.equal((await sendWebhook(paymentSucceeded(order.id, order.total))).status, 200);
    const cancelled = await call('POST', `/api/orders/${order.id}/status`, {
      token: actors.restaurants[0].token,
      body: { status: 'CANCELLED', reason: 'Closed' },
    });
    assert.deepEqual([cancelled.status, cancelled.json.status], [200, 'CANCELLED']);
    await waitFor(async () => (await paymentOf(order.id)).status === 'REFUNDED', 'the refund');
  });

  console.log('Dispatch, tracking and delivery');
  await test('an order goes from PLACED to DELIVERED with the brief\'s names and paths', async () => {
    const [customer] = actors.customers;
    const [restaurant] = actors.restaurants;
    const order = await placeOrder(customer);
    assert.equal((await sendWebhook(paymentSucceeded(order.id, order.total))).status, 200);

    const stream = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { Authorization: `Bearer ${customer.token}`, Accept: 'text/event-stream' },
    });
    assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
    let events = '';
    const finished = (async () => {
      for await (const chunk of stream.body) events += Buffer.from(chunk).toString();
    })();
    finished.catch(() => {}); // reported where it is awaited
    const asJson = await call('GET', `/api/orders/${order.id}/track`, { token: customer.token });
    assert.equal(asJson.json.data.tracking.orderId, order.id);

    // Skipped steps are illegal.
    assert.equal((await setStatus(order.id, restaurant, 'READY')).status, 409);
    for (const status of ['ACCEPTED', 'READY']) {
      const res = await setStatus(order.id, restaurant, status);
      assert.deepEqual([res.status, res.json.status], [200, status], JSON.stringify(res.json));
    }

    const { rider, offers } = await waitFor(async () => {
      for (const candidate of actors.riders) {
        const res = await call('GET', `/api/riders/${candidate.id}/offers`, { token: candidate.token });
        assert.equal(res.status, 200);
        assert.ok(Array.isArray(res.json.offers));
        if (res.json.offers.length > 0) return { rider: candidate, offers: res.json.offers };
      }
      return null;
    }, 'an offer');
    assert.equal(offers.length, 1);
    assert.deepEqual(Object.keys(offers[0]), ['offer_id', 'order_id']);
    assert.equal(offers[0].order_id, order.id);

    const other = actors.riders.find((r) => r.id !== rider.id);
    const acceptPath = (r) => `/api/riders/${r.id}/offers/${offers[0].offer_id}/accept`;
    assert.equal((await call('POST', acceptPath(other), { token: other.token })).status, 404);
    assert.equal((await call('POST', acceptPath(rider), { token: rider.token })).status, 200);

    const position = await call('POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { latitude: 26.761, longitude: 83.374 },
    });
    assert.equal(position.status, 200, JSON.stringify(position.json));
    await waitFor(() => events.includes('event: location') && events.includes('26.761'), 'the position event');
    // The brief writes positions as lat and lng.
    const short = await call('POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: { lat: 26.762, lng: 83.375 },
    });
    assert.equal(short.status, 200, JSON.stringify(short.json));
    assert.deepEqual(
      [short.json.data.location.latitude, short.json.data.location.longitude],
      [26.762, 83.375],
    );
    await waitFor(() => events.includes('26.762'), 'the second position event');
    for (const status of ['PICKED_UP', 'DELIVERED']) {
      const res = await setStatus(order.id, rider, status);
      assert.deepEqual([res.status, res.json.id, res.json.status], [200, order.id, status]);
      assert.equal(res.json.total, order.total);
    }
    await finished;
    assert.match(events, /event: status[\s\S]*DELIVERED[\s\S]*event: end/);
    const final = await readOrder(order.id);
    assert.deepEqual([final.id, final.status, final.total], [order.id, 'DELIVERED', order.total]);
  });

  console.log('GET /docs');
  await test('the API reference lists the brief\'s endpoints, and only ones that exist', async () => {
    const { status, json } = await call('GET', '/docs/openapi.json');
    assert.deepEqual([status, json.openapi], [200, '3.1.0']);
    const operations = Object.entries(json.paths).flatMap(([path, item]) =>
      Object.entries(item).map(([method, operation]) => ({ method, path, operation })),
    );
    const names = operations.map(({ method, path }) => `${method.toUpperCase()} ${path}`);
    for (const name of [
      'POST /api/orders', 'GET /api/orders/{id}', 'POST /api/orders/{id}/status', 'GET /api/orders/{id}/track',
      'POST /api/riders/{id}/location', 'GET /api/riders/{id}/offers', 'POST /api/riders/{id}/offers/{offerId}/accept',
      'POST /api/payments/webhook', 'POST /api/eval/actors',
    ]) {
      assert.ok(names.includes(name), name);
    }
    for (const { method, path, operation } of operations) {
      const url = path.replace(/\{\w+\}/g, () => crypto.randomUUID());
      const res = await call(method.toUpperCase(), url);
      assert.notEqual(res.json.code, 'ROUTE_NOT_FOUND', `${method} ${path}`);
      if (operation.security.length > 0) assert.equal(res.status, 401, `${method} ${path}`);
    }

    const page = await fetch(`${baseUrl}/docs`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const html = await page.text();
    for (const { path } of operations) assert.ok(html.includes(path), path);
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

  const server = await startServer({
    NODE_ENV: 'staging',
    MONGODB_URI: mongoUri.href,
    PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    EVAL_MODE_ENABLED: 'true',
    EVAL_SECRET: '',
    REFUND_WORKER_INTERVAL_MS: '500',
    DISPATCH_POLL_INTERVAL_MS: '500',
  });
  ({ baseUrl } = server);
  let completed = false;
  try {
    await server.ready();
    await runTests(prisma);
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
  console.log(`SUCCESS: All ${passed} evaluator contract tests passed.`);
} catch (err) {
  console.error('TEST FAILED:', err);
  process.exitCode = 1;
} finally {
  await disconnectRedis();
  await disconnectMySQL();
}
