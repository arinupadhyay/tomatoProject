/**
 * A dispatch simulation over HTTP: by default 200 orders and 100 moving riders.
 *
 *   npm run simulate -- [--url http://localhost:5000] [--orders 200] [--riders 100]
 *                       [--restaurants 10] [--customers 50] [--capacity 2] [--seconds 60]
 *
 * It needs a running server with EVAL_MODE_ENABLED=true, and PAYMENT_WEBHOOK_SECRET set to the
 * server's value, in the terminal or in backend/.env. It creates real rows there, so point it only
 * at a server whose data is throwaway.
 *
 * Every order is paid by a signed webhook, accepted and made ready by its restaurant, and then
 * delivered by whichever rider the dispatcher offers it to. Riders send a position every 5 seconds
 * and look for offers every 2. Each accept is sent twice at the same time, and once by a rider who
 * was not offered the order. The exit code is 1 if an order got two riders, a rider had more orders
 * than their capacity, an accept that should be refused was not, or an order was not delivered.
 */
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import 'dotenv/config';

const NEAR = { lat: 26.7606, lng: 83.3732 };
const LOCATION_INTERVAL_MS = 5_000;
const OFFER_POLL_MS = 2_000;
const DELIVERY_STEP_MS = 1_000;
// After the last order was placed, how long the riders get to finish.
const FINISH_TIMEOUT_MS = 90_000;

const { values: options } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:5000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    restaurants: { type: 'string', default: '10' },
    customers: { type: 'string', default: '50' },
    capacity: { type: 'string', default: '2' },
    seconds: { type: 'string', default: '60' },
  },
});

function readCount(name, max) {
  const value = Number(options[name]);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`--${name} must be a whole number from 1 to ${max}.`);
  }
  return value;
}

const settings = {
  orders: readCount('orders', 5_000),
  riders: readCount('riders', 200),
  restaurants: readCount('restaurants', 50),
  customers: readCount('customers', 200),
  capacity: readCount('capacity', 50),
  seconds: readCount('seconds', 3_600),
};
const baseUrl = options.url.replace(/\/+$/, '');
const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET;

const problems = [];
const unexpected = new Map();
const assignedRider = new Map(); // order ID -> rider ID
const readyAt = new Map(); // order ID -> when the restaurant's READY was sent
const waitTimes = []; // milliseconds from READY until a rider saw the offer
const delivered = new Set();
let placedOrders = 0;
let isFinished = false;

/** Resolves to { status, json, retryAfterMs }. A failure to connect counts as status 0. */
async function call(method, path, { token, body, headers = {} } = {}) {
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    });
    return {
      status: res.status,
      json: await res.json().catch(() => ({})),
      retryAfterMs: Number(res.headers.get('retry-after') ?? 0) * 1000,
    };
  } catch (err) {
    return { status: 0, json: { code: err?.cause?.code ?? 'NETWORK_ERROR' } };
  }
}

function noteUnexpected(step, { status, json }) {
  const key = `${step}: ${status} ${json.code ?? ''}`.trim();
  unexpected.set(key, (unexpected.get(key) ?? 0) + 1);
}

/** Repeats a step that is safe to repeat until it succeeds. */
async function mustSucceed(step, send, attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await send();
    if (res.status >= 200 && res.status < 300) return res.json;
    noteUnexpected(step, res);
    if (attempt >= attempts) throw new Error(`${step} failed: ${res.status} ${res.json.code ?? ''}`);
    await sleep(Math.max(500 * attempt, res.retryAfterMs ?? 0));
  }
}

function payOrder(order) {
  const body = JSON.stringify({
    id: `evt_sim_${crypto.randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  return call('POST', '/api/payments/webhook', {
    body,
    headers: { 'X-Signature': signEvent(body) },
  });
}

function signEvent(body) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', webhookSecret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

/** Customer and restaurant: places, pays, accepts and prepares one order. */
async function runOrder(index, { restaurants, customers }) {
  const restaurant = restaurants[index % restaurants.length];
  const customer = customers[index % customers.length];
  const key = crypto.randomUUID();
  const order = await mustSucceed('place order', () =>
    call('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': key },
      body: {
        restaurantId: restaurant.id,
        deliveryAddressId: customer.deliveryAddressId,
        items: [{ menuItemId: restaurant.menu[index % restaurant.menu.length].id, quantity: 1 }],
        paymentMethod: 'UPI',
      },
    }),
  );
  placedOrders += 1;
  await mustSucceed('pay order', () => payOrder(order));
  for (const status of ['ACCEPTED', 'READY']) {
    if (status === 'READY') readyAt.set(order.id, Date.now());
    await mustSucceed(status, () =>
      call('POST', `/api/orders/${order.id}/status`, { token: restaurant.token, body: { status } }),
    );
  }
}

function createRider(actor) {
  return { ...actor, position: { ...actor.location }, activeOrders: new Set(), seenOffers: new Set() };
}

async function sendPositions(rider) {
  await sleep(Math.random() * LOCATION_INTERVAL_MS);
  while (!isFinished) {
    // About 40 metres in a random direction, always back towards the centre.
    for (const axis of ['lat', 'lng']) {
      rider.position[axis] += (Math.random() - 0.5) * 0.0008 + (NEAR[axis] - rider.position[axis]) * 0.02;
    }
    const res = await call('POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: rider.position,
    });
    if (res.status !== 200) noteUnexpected('location', res);
    await sleep(Math.max(LOCATION_INTERVAL_MS, res.retryAfterMs ?? 0));
  }
}

async function deliver(rider, orderId) {
  for (const status of ['PICKED_UP', 'DELIVERED']) {
    await sleep(DELIVERY_STEP_MS * (1 + Math.random()));
    await mustSucceed(status, () =>
      call('POST', `/api/orders/${orderId}/status`, { token: rider.token, body: { status } }),
    );
  }
  rider.activeOrders.delete(orderId);
  delivered.add(orderId);
}

async function answerOffer(rider, { offer_id: offerId, order_id: orderId }, riders) {
  if (readyAt.has(orderId)) waitTimes.push(Date.now() - readyAt.get(orderId));
  const accept = (by) =>
    call('POST', `/api/riders/${by.id}/offers/${offerId}/accept`, { token: by.token });
  const stranger = riders[(riders.indexOf(rider) + 1) % riders.length];
  const [first, second, stolen] = await Promise.all([
    accept(rider),
    accept(rider),
    stranger === rider ? { status: 404 } : accept(stranger),
  ]);
  if (stolen.status === 200) problems.push(`rider ${stranger.id} accepted an offer made to ${rider.id}`);
  if (first.status !== 200 && second.status !== 200) {
    noteUnexpected('accept', first);
    return;
  }

  if (assignedRider.has(orderId)) {
    problems.push(`order ${orderId} was assigned twice`);
  }
  assignedRider.set(orderId, rider.id);
  rider.activeOrders.add(orderId);
  if (rider.activeOrders.size > rider.capacity) {
    problems.push(`rider ${rider.id} has ${rider.activeOrders.size} orders, capacity ${rider.capacity}`);
  }
  await deliver(rider, orderId);
}

async function takeOffers(rider, riders) {
  await sleep(Math.random() * OFFER_POLL_MS);
  while (!isFinished) {
    const res = await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    if (res.status !== 200) noteUnexpected('offers', res);
    for (const offer of res.json.offers ?? []) {
      if (rider.seenOffers.has(offer.offer_id)) continue;
      rider.seenOffers.add(offer.offer_id);
      answerOffer(rider, offer, riders).catch((err) => problems.push(err.message));
    }
    await sleep(Math.max(OFFER_POLL_MS, res.retryAfterMs ?? 0));
  }
}

const percentile = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];

async function main() {
  if (!webhookSecret) {
    throw new Error("PAYMENT_WEBHOOK_SECRET is not set. It must be the server's value.");
  }
  console.log(
    `${settings.orders} orders in ${settings.seconds} s, ${settings.riders} riders with capacity ${settings.capacity}, against ${baseUrl}`,
  );
  const { data } = await mustSucceed('create actors', () =>
    call('POST', '/api/eval/actors', {
      body: {
        riders: settings.riders,
        restaurants: settings.restaurants,
        customers: settings.customers,
        near: NEAR,
        rider_capacity: settings.capacity,
      },
    }),
  );
  const riders = data.riders.map(createRider);
  const background = riders.flatMap((rider) => [sendPositions(rider), takeOffers(rider, riders)]);

  const startedAt = Date.now();
  const intervalMs = (settings.seconds * 1000) / settings.orders;
  const orders = Array.from({ length: settings.orders }, async (_, index) => {
    await sleep(index * intervalMs);
    await runOrder(index, data);
  });
  const progress = setInterval(
    () => console.log(`  placed ${placedOrders}, assigned ${assignedRider.size}, delivered ${delivered.size}`),
    10_000,
  );
  for (const result of await Promise.allSettled(orders)) {
    if (result.status === 'rejected') problems.push(result.reason.message);
  }
  const giveUpAt = Date.now() + FINISH_TIMEOUT_MS;
  while (delivered.size < readyAt.size && Date.now() < giveUpAt) await sleep(250);
  const elapsedSec = (Date.now() - startedAt) / 1000;
  isFinished = true;
  clearInterval(progress);
  await Promise.all(background);

  const undelivered = settings.orders - delivered.size;
  if (undelivered > 0) problems.push(`${undelivered} orders were not delivered`);
  waitTimes.sort((a, b) => a - b);
  console.log(`\nPlaced ${placedOrders}, assigned ${assignedRider.size}, delivered ${delivered.size} in ${elapsedSec.toFixed(0)} s`);
  if (waitTimes.length > 0) {
    const [median, p95, max] = [0.5, 0.95, 1].map((share) => (percentile(waitTimes, share) / 1000).toFixed(1));
    console.log(
      `From READY until the rider saw the offer: median ${median} s, 95% within ${p95} s, longest ${max} s (riders look every ${OFFER_POLL_MS / 1000} s)`,
    );
  }
  if (unexpected.size > 0) console.log('Answers other than success:', Object.fromEntries(unexpected));
  if (problems.length > 0) {
    console.error(`FAILED:\n  ${problems.slice(0, 20).join('\n  ')}`);
    process.exitCode = 1;
  } else {
    console.log('PASSED: no order had two riders, and no rider had more orders than their capacity.');
  }
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
