/**
 * Order tracking, live stream and live ETA tests, over HTTP.
 * How to run them safely: see scripts/lib/isolatedStores.js.
 *
 * The app reaches the test Redis through a small TCP proxy in this process, so an outage can be
 * simulated without touching the Redis server. Routing uses a stub, so no real provider is called.
 */
import './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const redisUrl = new URL(process.env.REDIS_URL);
const redisLink = await createRedisProxy(new URL(redisUrl));
redisUrl.hostname = '127.0.0.1';
redisUrl.port = String(redisLink.port);
process.env.REDIS_URL = redisUrl.href;

// Imported only now, so that the app reads the proxy's address.
const { RESTAURANT, metersAway, runWithHarness } = await import('./lib/riderTestHarness.js');
const { env } = await import('../src/config/env.js');
const { RoutingError, registerRoutingProvider } = await import(
  '../src/routing/routingProvider.interface.js'
);
const { createServerLifecycle } = await import('../src/server.js');
const { updateDeliveryStatus } = await import('../src/services/delivery.service.js');
const { dispatchOrder } = await import('../src/services/dispatch.service.js');
const { ensureOrderEtaInitialized } = await import('../src/services/eta.service.js');
const { publishLocationChange, recordRiderLocation } = await import(
  '../src/services/riderLocation.service.js'
);
const { processPendingRoutingJobsBatch } = await import('../src/services/routingWorker.service.js');
const { publishEtaChange } = await import('../src/services/trackingEvents.service.js');
const { closeTrackingStreams, getTrackingStreamStats } = await import(
  '../src/services/trackingStream.service.js'
);

const DESTINATION = { latitude: 12.975, longitude: 77.605 };
const RIDER_TO_RESTAURANT_SEC = 200;
const RIDER_TO_CUSTOMER_SEC = 400;
const RESTAURANT_TO_CUSTOMER_SEC = 500;
const PICKUP_BUFFER_SEC = env.etaPickupBufferSec;

async function createRedisProxy(target) {
  const sockets = new Set();
  let isUp = true;
  const server = net.createServer((incoming) => {
    if (!isUp) {
      incoming.destroy();
      return;
    }
    const outgoing = net.connect(Number(target.port || 6379), target.hostname);
    for (const [from, to] of [[incoming, outgoing], [outgoing, incoming]]) {
      sockets.add(from);
      from.pipe(to);
      from.on('error', () => {});
      from.on('close', () => {
        sockets.delete(from);
        to.destroy();
      });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  return {
    port: server.address().port,
    cut() {
      isUp = false;
      sockets.forEach((socket) => socket.destroy());
    },
    restore() {
      isUp = true;
    },
  };
}

/** Records every request, and answers by where the route ends. */
const routing = {
  provider: 'mock_routing',
  calls: [],
  failure: null,
  durations: {},
  reset() {
    this.calls = [];
    this.failure = null;
    this.durations = { toRestaurant: RIDER_TO_RESTAURANT_SEC, toCustomer: RIDER_TO_CUSTOMER_SEC };
  },
  async computeRoute({ origin, destination, travelMode, routingPreference }) {
    this.calls.push({ origin, destination });
    if (this.failure) throw this.failure;
    const fromRestaurant = origin.lat === RESTAURANT.latitude && origin.lng === RESTAURANT.longitude;
    const toRestaurant = destination.lat === RESTAURANT.latitude;
    return {
      provider: this.provider,
      routeSource: 'GOOGLE_ROUTES',
      isApproximate: false,
      isSimulated: true,
      travelMode,
      routingPreference,
      distanceMeters: 1000,
      durationSeconds: fromRestaurant
        ? RESTAURANT_TO_CUSTOMER_SEC
        : this.durations[toRestaurant ? 'toRestaurant' : 'toCustomer'],
      staticDurationSeconds: 1,
      encodedPolyline: null,
      fetchedAt: new Date().toISOString(),
    };
  },
};
registerRoutingProvider('mock_routing', routing);

await runWithHarness(
  'order tracking',
  async ({
    prisma,
    redis,
    test: baseTest,
    api,
    baseUrl,
    createActor,
    createRider,
    createOrder,
    createAssignedOrder,
    waitFor,
    customer,
    owner,
    admin,
    restaurant,
  }) => {
    const openStreams = new Set();

    async function test(name, fn) {
      await baseTest(name, async () => {
        routing.reset();
        try {
          await fn();
        } finally {
          openStreams.forEach((stream) => stream.close());
          openStreams.clear();
        }
        // Every test also proves that nothing is left behind.
        await waitFor(() => getTrackingStreamStats().streams === 0, `streams closed after: ${name}`);
        assert.deepEqual(getTrackingStreamStats(), {
          streams: 0,
          users: 0,
          topics: 0,
          channels: 0,
          hasSubscriber: false,
        });
      });
    }

    const track = (order, actor) =>
      api('GET', `/api/orders/${order.id}/track`, { token: actor?.token });
    const getTracking = async (order, actor = customer) => {
      const res = await track(order, actor);
      assert.equal(res.status, 200, res.code);
      return res.data.tracking;
    };
    const outcome = (res) => [res.status, res.code];
    const move = (rider, position, timestamp) =>
      api('POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { ...position, ...(timestamp ? { timestamp } : {}) },
      });
    const setDelivery = (order, rider, targetStatus) =>
      updateDeliveryStatus({ orderId: order.id, userId: rider.userId, targetStatus });
    const restaurantAction = (order, action, body) =>
      api('POST', `/api/restaurants/${restaurant.id}/orders/${order.id}/${action}`, {
        token: owner.token,
        body: body ?? {},
      });
    const cancel = (order, actor) =>
      api('POST', `/api/orders/${order.id}/cancel`, { token: actor.token, body: { reason: 'Test' } });

    /** An assigned order whose restaurant-to-customer time is known. */
    async function createTrackedOrder({ rider, overrides = {} } = {}) {
      const assigned = rider ?? (await createRider());
      const order = await createAssignedOrder(assigned, {
        routeDurationSeconds: RESTAURANT_TO_CUSTOMER_SEC,
        routeSource: 'GOOGLE_ROUTES',
        routeIsApproximate: false,
        initialEstimatedDeliveryAt: new Date(),
        ...overrides,
      });
      return { order, rider: assigned };
    }

    /** Pays with the simulated gateway, as its signed notification would. */
    async function payThroughWebhook(order) {
      const initiated = await api('POST', '/api/payments/initiate', {
        token: customer.token,
        body: { orderId: order.id },
      });
      assert.equal(initiated.status, 200, initiated.code);
      const body = JSON.stringify({
        eventId: `evt_${order.id}`,
        eventType: 'payment.captured',
        providerOrderId: initiated.data.providerOrderId,
        providerPaymentId: `mock_pay_${order.id}`,
        amountPaise: initiated.data.amountPaise,
        currency: 'INR',
      });
      const signature = crypto.createHmac('sha256', env.paymentWebhookSecret).update(body).digest('hex');
      const res = await fetch(`${baseUrl}/api/payments/webhooks/mock_gateway`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Mock-Signature': signature },
        body,
      });
      assert.equal(res.status, 200, await res.text());
    }

    /** Opens a stream and collects its events. Rejects with { status, code } if it is refused. */
    function openStream(order, actor = customer) {
      return new Promise((resolve, reject) => {
        const events = [];
        const request = http.get(
          `${baseUrl}/api/orders/${order.id}/track/stream`,
          { headers: { Authorization: `Bearer ${actor.token}` }, agent: false },
          (res) => {
            let buffer = '';
            res.setEncoding('utf8');
            if (res.statusCode !== 200) {
              res.on('data', (chunk) => (buffer += chunk));
              res.on('end', () => reject({ status: res.statusCode, code: JSON.parse(buffer).code }));
              return;
            }
            const stream = {
              events,
              headers: res.headers,
              isEnded: false,
              response: res,
              close: () => request.destroy(),
              of: (type) => events.filter((e) => e.type === type).map((e) => e.data),
              last: (type) => stream.of(type).at(-1),
              next: (type, matches = () => true) =>
                waitFor(() => stream.of(type).find(matches), `${type} event`),
            };
            res.on('data', (chunk) => {
              buffer += chunk;
              const frames = buffer.split('\n\n');
              buffer = frames.pop();
              for (const frame of frames) {
                const type = /^event: (.*)$/m.exec(frame)?.[1];
                if (type) events.push({ type, data: JSON.parse(/^data: (.*)$/m.exec(frame)[1]) });
              }
            });
            res.on('close', () => (stream.isEnded = true));
            res.on('error', () => {});
            openStreams.add(stream);
            stream.next('snapshot').then(() => resolve(stream), reject);
          },
        );
        request.on('error', (err) => reject(err));
      });
    }

    async function assertRefused(promise, status, code) {
      await assert.rejects(promise, (err) => {
        assert.deepEqual([err.status, err.code], [status, code]);
        return true;
      });
    }

    async function ageEta(order, seconds) {
      const key = `tracking:eta:${order.id}`;
      const eta = JSON.parse(await redis.get(key));
      eta.calculatedAtMs -= seconds * 1000;
      await redis.set(key, JSON.stringify(eta));
      // The retry gate and the cached routes would have expired by then too.
      const expired = [...(await redis.keys('tracking:eta-gate:*')), ...(await redis.keys('routing:*'))];
      if (expired.length > 0) await redis.del(expired);
    }

    // -----------------------------------------------------------------------
    // Access
    // -----------------------------------------------------------------------

    await test('a customer can track their own order', async () => {
      const { order } = await createTrackedOrder();
      const tracking = await getTracking(order);
      assert.equal(tracking.orderId, order.id);
      assert.equal(tracking.status, 'RIDER_ASSIGNED');
      assert.equal(tracking.isLive, true);
      assert.deepEqual(tracking.restaurant, { name: restaurant.name, ...RESTAURANT });
      assert.deepEqual(tracking.destination, DESTINATION);
      assert.ok(tracking.progress.assignedAt);
    });

    await test("a customer can't track or stream another customer's order", async () => {
      const { order } = await createTrackedOrder();
      const stranger = await createActor('CUSTOMER');
      assert.deepEqual(outcome(await track(order, stranger)), [403, 'FORBIDDEN']);
      await assertRefused(openStream(order, stranger), 403, 'FORBIDDEN');
      assert.equal(getTrackingStreamStats().topics, 0);
    });

    await test('unknown orders, bad IDs and missing logins are refused', async () => {
      const unknown = { id: crypto.randomUUID() };
      assert.deepEqual(outcome(await track(unknown, customer)), [404, 'ORDER_NOT_FOUND']);
      assert.deepEqual(outcome(await track({ id: 'nope' }, customer)), [400, 'VALIDATION_ERROR']);
      assert.deepEqual(outcome(await track(unknown)), [401, 'UNAUTHORIZED']);
      await assertRefused(openStream(unknown), 404, 'ORDER_NOT_FOUND');
      await assertRefused(openStream(unknown, { token: 'invalid' }), 401, 'INVALID_TOKEN');
    });

    await test('the assigned rider can track, and still see the result after delivery', async () => {
      const { order, rider } = await createTrackedOrder();
      assert.equal((await getTracking(order, rider)).status, 'RIDER_ASSIGNED');
      const stream = await openStream(order, rider);
      assert.equal(stream.last('snapshot').orderId, order.id);
      await setDelivery(order, rider, 'PICKED_UP');
      await setDelivery(order, rider, 'DELIVERED');
      assert.equal((await getTracking(order, rider)).status, 'DELIVERED');
    });

    await test("an unrelated rider gets the same answer as for an order that doesn't exist", async () => {
      const { order } = await createTrackedOrder();
      const other = await createRider();
      assert.deepEqual(outcome(await track(order, other)), [404, 'DELIVERY_NOT_FOUND']);
      assert.deepEqual(outcome(await track({ id: crypto.randomUUID() }, other)), [404, 'DELIVERY_NOT_FOUND']);
      await assertRefused(openStream(order, other), 404, 'DELIVERY_NOT_FOUND');
    });

    await test('only the staff who may see orders of this restaurant, and admins, can track', async () => {
      const { order } = await createTrackedOrder();
      const [manager, operator, menuEditor, former, otherOwner] = await Promise.all(
        Array.from({ length: 5 }, () => createActor('RESTAURANT_OWNER')),
      );
      const staff = [
        [manager, 'MANAGER', true],
        [operator, 'ORDER_OPERATOR', true],
        [menuEditor, 'MENU_EDITOR', true],
        [former, 'MANAGER', false],
      ];
      await prisma.restaurantStaff.createMany({
        data: staff.map(([user, staffRole, isActive]) => ({
          restaurantId: restaurant.id,
          userId: user.userId,
          staffRole,
          isActive,
        })),
      });
      for (const allowed of [owner, manager, operator, admin]) {
        assert.equal((await track(order, allowed)).status, 200);
      }
      for (const refused of [menuEditor, former, otherOwner]) {
        assert.deepEqual(outcome(await track(order, refused)), [403, 'FORBIDDEN']);
        await assertRefused(openStream(order, refused), 403, 'FORBIDDEN');
      }
    });

    await test('no private rider or customer data leaves through tracking', async () => {
      const { order, rider } = await createTrackedOrder();
      const user = await prisma.user.update({
        where: { id: rider.userId },
        data: { fullName: 'Asha Verma-Private' },
      });
      await prisma.riderProfile.update({ where: { id: rider.id }, data: { vehicleNumber: 'KA01XX9999' } });
      const stream = await openStream(order);
      await move(rider, metersAway(400));
      await stream.next('location');
      await setDelivery(order, rider, 'PICKED_UP');
      await stream.next('status');

      const sent = JSON.stringify([await getTracking(order), stream.events]);
      const secrets = [
        rider.id, rider.userId, user.email, user.phone, 'Verma-Private', 'KA01XX9999',
        customer.userId, restaurant.id, '10 MG Road', rider.token,
      ];
      for (const secret of secrets) assert.ok(!sent.includes(secret), `leaked ${secret}`);
      assert.deepEqual(stream.last('snapshot').rider, { firstName: 'Asha', vehicleType: 'SCOOTER' });
    });

    // -----------------------------------------------------------------------
    // Snapshot: location and ETA
    // -----------------------------------------------------------------------

    await test('before a rider is assigned there is a status and ETA but no rider or location', async () => {
      for (const status of ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'SEARCHING_RIDER']) {
        const order = await createOrder(status, {
          routeDurationSeconds: RESTAURANT_TO_CUSTOMER_SEC,
          routeSource: 'GOOGLE_ROUTES',
          preparingAt: new Date(),
        });
        const tracking = await getTracking(order);
        assert.equal(tracking.status, status);
        assert.equal(tracking.rider, null);
        assert.equal(tracking.location, null);
        assert.equal(tracking.locationStatus, 'NO_RIDER');
        const waiting = ['CONFIRMED', 'PREPARING'].includes(status) ? restaurant.avgPrepTimeMin * 60 : 0;
        const expected = waiting + env.etaDispatchAllowanceSec + PICKUP_BUFFER_SEC + RESTAURANT_TO_CUSTOMER_SEC;
        assert.ok(Math.abs(tracking.eta.remainingSeconds - expected) <= 2, `${status} ETA`);
      }
      assert.equal(routing.calls.length, 0);
    });

    await test('an unpaid order has no ETA', async () => {
      const { eta } = await getTracking(await createOrder('PENDING_PAYMENT'));
      assert.deepEqual([eta.isAvailable, eta.reason], [false, 'ORDER_NOT_CONFIRMED']);
    });

    await test('after assignment the latest rider coordinates are returned', async () => {
      const { order, rider } = await createTrackedOrder();
      const position = metersAway(321);
      const recordedAt = new Date().toISOString();
      assert.equal((await move(rider, { ...position, heading: 90, speed: 20 }, recordedAt)).status, 200);
      const tracking = await getTracking(order);
      assert.equal(tracking.locationStatus, 'FRESH');
      const { ageSeconds, ...location } = tracking.location;
      assert.deepEqual(location, { ...position, heading: 90, speedKmh: 20, recordedAt, isFresh: true });
      assert.ok(ageSeconds >= 0 && ageSeconds < 5);
    });

    await test("an older GPS update can't replace a newer one, in the snapshot or the stream", async () => {
      const { order, rider } = await createTrackedOrder();
      const stream = await openStream(order);
      const now = Date.now();
      assert.equal((await move(rider, metersAway(300), new Date(now).toISOString())).status, 200);
      await stream.next('location', (e) => e.location.latitude === metersAway(300).latitude);
      const late = await move(rider, metersAway(900), new Date(now - 5_000).toISOString());
      assert.deepEqual(outcome(late), [409, 'STALE_LOCATION']);
      // Two servers can also publish out of order, after Redis accepted both.
      await publishLocationChange({
        riderId: rider.id,
        ...metersAway(900),
        heading: null,
        speedKmh: null,
        recordedAt: new Date(now - 5_000).toISOString(),
      });
      await sleep(150);
      assert.equal((await getTracking(order)).location.latitude, metersAway(300).latitude);
      assert.ok(stream.of('location').every((e) => e.location.latitude !== metersAway(900).latitude));
    });

    await test('a stale location is marked, and gives no ETA except the last valid one', async () => {
      const { order } = await createTrackedOrder();
      const before = await getTracking(order);
      assert.equal(before.eta.isAvailable, true);
      env.riderLocationTtlSec = 1;
      await sleep(1_100);
      const after = await getTracking(order);
      assert.equal(after.locationStatus, 'STALE');
      assert.equal(after.location.isFresh, false);
      assert.equal(after.location.latitude, before.location.latitude);
      assert.deepEqual(
        [after.eta.isAvailable, after.eta.reason, after.eta.remainingSeconds, after.eta.estimatedDeliveryAt],
        [false, 'RIDER_LOCATION_STALE', null, null],
      );
      assert.deepEqual(after.eta.lastValid, {
        estimatedDeliveryAt: before.eta.estimatedDeliveryAt,
        calculatedAt: before.eta.calculatedAt,
        isFresh: false,
      });
    });

    await test('a missing or expired location is reported as unknown, without an ETA', async () => {
      const { order, rider } = await createTrackedOrder();
      await redis.del(`riders:location:${rider.id}`);
      const tracking = await getTracking(order);
      assert.deepEqual([tracking.location, tracking.locationStatus], [null, 'UNKNOWN']);
      assert.deepEqual([tracking.eta.isAvailable, tracking.eta.reason], [false, 'RIDER_LOCATION_MISSING']);
      assert.equal(routing.calls.length, 0);
    });

    await test('the ETA goes rider to restaurant to customer, then rider to customer', async () => {
      const { order, rider } = await createTrackedOrder();
      const start = metersAway(500);
      const toRestaurant = (await getTracking(order)).eta;
      assert.deepEqual(routing.calls, [
        {
          origin: { lat: start.latitude, lng: start.longitude },
          destination: { lat: RESTAURANT.latitude, lng: RESTAURANT.longitude },
        },
      ]);
      const expected = RIDER_TO_RESTAURANT_SEC + PICKUP_BUFFER_SEC + RESTAURANT_TO_CUSTOMER_SEC;
      assert.ok(Math.abs(toRestaurant.remainingSeconds - expected) <= 2);
      assert.equal(toRestaurant.remainingMinutes, Math.ceil(toRestaurant.remainingSeconds / 60));
      assert.equal(toRestaurant.isApproximate, false);

      await setDelivery(order, rider, 'PICKED_UP');
      const toCustomer = (await getTracking(order)).eta;
      assert.deepEqual(routing.calls[1], {
        origin: { lat: start.latitude, lng: start.longitude },
        destination: { lat: DESTINATION.latitude, lng: DESTINATION.longitude },
      });
      assert.ok(Math.abs(toCustomer.remainingSeconds - RIDER_TO_CUSTOMER_SEC) <= 2);
    });

    await test('a real zero-minute ETA differs from an unavailable one', async () => {
      const { order, rider } = await createTrackedOrder();
      await setDelivery(order, rider, 'PICKED_UP');
      routing.durations.toCustomer = 0;
      const { eta } = await getTracking(order);
      assert.deepEqual([eta.isAvailable, eta.remainingSeconds, eta.remainingMinutes], [true, 0, 0]);
    });

    await test("missing route information gives no ETA instead of a made-up one", async () => {
      const waiting = await getTracking(await createOrder('CONFIRMED'));
      assert.deepEqual([waiting.eta.isAvailable, waiting.eta.reason], [false, 'ROUTE_UNAVAILABLE']);
      assert.equal(waiting.eta.remainingSeconds, null);

      const { order } = await createTrackedOrder();
      await prisma.order.update({ where: { id: order.id }, data: { routeDurationSeconds: null } });
      const assigned = await getTracking(order);
      assert.deepEqual([assigned.eta.isAvailable, assigned.eta.reason], [false, 'ROUTE_UNAVAILABLE']);
      assert.equal(routing.calls.length, 0);
    });

    await test('a routing failure keeps tracking working, and retries are spaced out', async () => {
      const { order } = await createTrackedOrder();
      routing.failure = new RoutingError('down', { isTransient: true });
      for (let i = 0; i < 3; i += 1) {
        const tracking = await getTracking(order);
        assert.equal(tracking.locationStatus, 'FRESH');
        assert.deepEqual([tracking.eta.isAvailable, tracking.eta.reason], [false, 'ROUTING_UNAVAILABLE']);
      }
      assert.equal(routing.calls.length, 1);
    });

    await test('after a routing failure a recent ETA stays, and an old one is only the last valid', async () => {
      const { order } = await createTrackedOrder();
      const first = (await getTracking(order)).eta;
      routing.failure = new RoutingError('down', { isTransient: true });
      await ageEta(order, 130);
      const recent = (await getTracking(order)).eta;
      assert.equal(recent.isAvailable, true);
      assert.equal(Date.parse(recent.calculatedAt), Date.parse(first.calculatedAt) - 130_000);
      await ageEta(order, 60);
      const old = (await getTracking(order)).eta;
      assert.deepEqual([old.isAvailable, old.reason], [false, 'ROUTING_UNAVAILABLE']);
      assert.equal(old.lastValid.estimatedDeliveryAt, first.estimatedDeliveryAt);
      assert.equal(routing.calls.length, 3);
    });

    await test('the ETA is recalculated for real movement only, and at most once per interval', async () => {
      const { order, rider } = await createTrackedOrder();
      await getTracking(order);
      await move(rider, metersAway(100));
      await getTracking(order);
      assert.equal(routing.calls.length, 1, 'too soon');
      await ageEta(order, 61);
      await move(rider, metersAway(480));
      await getTracking(order);
      assert.equal(routing.calls.length, 1, 'moved only 20 m');
      await move(rider, metersAway(350));
      await Promise.all(Array.from({ length: 10 }, () => getTracking(order)));
      assert.equal(routing.calls.length, 2, 'moved 150 m, ten viewers, one request');
    });

    // -----------------------------------------------------------------------
    // Stream
    // -----------------------------------------------------------------------

    await test('the stream starts with the full tracking state, then sends heartbeats', async () => {
      env.trackingHeartbeatSec = 0.1;
      const { order } = await createTrackedOrder();
      await getTracking(order);
      const stream = await openStream(order);
      assert.match(stream.headers['content-type'], /^text\/event-stream/);
      assert.match(stream.headers['cache-control'], /no-cache/);
      assert.equal(stream.events[0].type, 'snapshot');
      const { serverTime: a, eta: etaA, location: locationA, ...streamed } = stream.last('snapshot');
      const { serverTime: b, eta: etaB, location: locationB, ...fetched } = await getTracking(order);
      assert.deepEqual(streamed, fetched);
      assert.equal(etaA.estimatedDeliveryAt, etaB.estimatedDeliveryAt);
      assert.equal(locationA.recordedAt, locationB.recordedAt);
      assert.ok(a && b);
      await waitFor(() => stream.of('heartbeat').length >= 2, 'heartbeats');
    });

    await test('the stream sends location updates without an order query for each one', async () => {
      const { order, rider } = await createTrackedOrder();
      const stream = await openStream(order);
      await stream.next('eta', (e) => e.eta.isAvailable);
      await sleep(100);
      const findOrder = prisma.order.findUnique;
      let orderReads = 0;
      prisma.order.findUnique = (...args) => {
        orderReads += 1;
        return findOrder.apply(prisma.order, args);
      };
      for (const meters of [480, 470, 460, 450, 440]) {
        await move(rider, metersAway(meters));
        const { orderId, locationStatus, location } = await stream.next(
          'location',
          (e) => e.location?.latitude === metersAway(meters).latitude,
        );
        assert.deepEqual([orderId, locationStatus, location.isFresh], [order.id, 'FRESH', true]);
        assert.ok(location.recordedAt);
      }
      assert.equal(orderReads, 0);
      await getTracking(order);
      assert.equal(orderReads, 1, 'the counter itself works');
      prisma.order.findUnique = findOrder;
      assert.equal(stream.of('status').length, 0);
      assert.equal(routing.calls.length, 1);
    });

    await test('the stream follows the whole lifecycle, from payment to delivery, and then ends', async () => {
      const rider = await createRider();
      const order = await createOrder('PENDING_PAYMENT', {
        payments: { create: { amount: '125.00', method: 'CARD', provider: 'mock_gateway' } },
      });
      const stream = await openStream(order);
      const step = async (status, run) => {
        await run();
        const event = await stream.next('status', (e) => e.status === status);
        assert.equal((await getTracking(order)).status, status);
        return event;
      };
      env.paymentWebhookSecret ||= crypto.randomBytes(32).toString('hex');
      await step('CONFIRMED', () =>
        payThroughWebhook(order),
      );
      await stream.next('eta', (e) => e.eta.isAvailable);
      await step('PREPARING', () => restaurantAction(order, 'accept'));
      await step('READY_FOR_PICKUP', () => restaurantAction(order, 'ready'));
      await step('SEARCHING_RIDER', () => dispatchOrder(order.id));
      const offer = await prisma.deliveryOffer.findFirst({ where: { orderId: order.id } });
      const assigned = await step('RIDER_ASSIGNED', () =>
        api('POST', `/api/riders/${rider.id}/offers/${offer.id}/accept`, { token: rider.token }),
      );
      assert.equal(assigned.previousStatus, 'SEARCHING_RIDER');
      assert.equal(assigned.rider.vehicleType, 'SCOOTER');
      await stream.next('location', (e) => e.locationStatus === 'FRESH');
      const pickedUp = await step('PICKED_UP', () => setDelivery(order, rider, 'PICKED_UP'));
      assert.ok(pickedUp.progress.pickedUpAt);
      await step('DELIVERED', () => setDelivery(order, rider, 'DELIVERED'));
      assert.equal((await stream.next('end')).reason, 'ORDER_DELIVERED');
      await waitFor(() => stream.isEnded, 'connection closed');
      assert.deepEqual(
        stream.of('status').map((e) => e.status),
        ['CONFIRMED', 'PREPARING', 'READY_FOR_PICKUP', 'SEARCHING_RIDER', 'RIDER_ASSIGNED', 'PICKED_UP', 'DELIVERED'],
      );
    });

    await test('OUT_FOR_DELIVERY is tracked like a picked-up order', async () => {
      const { order, rider } = await createTrackedOrder();
      await setDelivery(order, rider, 'PICKED_UP');
      await prisma.order.update({ where: { id: order.id }, data: { status: 'OUT_FOR_DELIVERY' } });
      const tracking = await getTracking(order);
      assert.deepEqual([tracking.status, tracking.locationStatus], ['OUT_FOR_DELIVERY', 'FRESH']);
      assert.ok(Math.abs(tracking.eta.remainingSeconds - RIDER_TO_CUSTOMER_SEC) <= 2);
    });

    await test('the stream sends the ETA when movement, pickup or a new route changes it', async () => {
      const { order, rider } = await createTrackedOrder();
      const stream = await openStream(order);
      const near = (seconds) => (e) => e.eta.isAvailable && Math.abs(e.eta.remainingSeconds - seconds) <= 3;
      const base = PICKUP_BUFFER_SEC + RESTAURANT_TO_CUSTOMER_SEC;
      await stream.next('eta', near(base + RIDER_TO_RESTAURANT_SEC));
      await ageEta(order, 61);
      await publishEtaChange(order.id);
      await sleep(100);
      routing.durations.toRestaurant = 100;
      await move(rider, metersAway(200));
      await stream.next('eta', near(base + 100));
      await setDelivery(order, rider, 'PICKED_UP');
      await stream.next('eta', near(RIDER_TO_CUSTOMER_SEC));

      const waiting = await createOrder('CONFIRMED');
      await ensureOrderEtaInitialized({ orderId: waiting.id });
      const waitingStream = await openStream(waiting);
      await processPendingRoutingJobsBatch();
      await waitingStream.next('eta', (e) => e.eta.source === 'GOOGLE_ROUTES_ESTIMATE');
    });

    await test('viewers are told when the rider goes silent, and when they are back', async () => {
      const { order, rider } = await createTrackedOrder();
      env.riderLocationTtlSec = 1;
      await move(rider, metersAway(450));
      const stream = await openStream(order);
      await stream.next('eta', (e) => e.eta.isAvailable);
      const stale = await stream.next('location', (e) => e.locationStatus === 'STALE');
      assert.equal(stale.location.latitude, metersAway(450).latitude);
      const eta = await stream.next('eta', (e) => e.eta.reason === 'RIDER_LOCATION_STALE');
      assert.ok(eta.eta.lastValid.calculatedAt);
      await move(rider, metersAway(440));
      await stream.next('location', (e) => e.location.latitude === metersAway(440).latitude);
      await waitFor(() => stream.last('eta').eta.isAvailable, 'ETA back');
    });

    await test('customers receive only the events of their own order', async () => {
      const otherCustomer = await createActor('CUSTOMER');
      const mine = await createTrackedOrder();
      const theirs = await createTrackedOrder({ overrides: { customerId: otherCustomer.userId } });
      const myStream = await openStream(mine.order);
      const theirStream = await openStream(theirs.order, otherCustomer);
      await Promise.all(
        [400, 390, 380].flatMap((m, i) => [
          move(mine.rider, metersAway(m), Date.now() - 100 + i),
          move(theirs.rider, metersAway(m + 1000), Date.now() - 100 + i),
        ]),
      );
      await setDelivery(theirs.order, theirs.rider, 'PICKED_UP');
      await theirStream.next('status');
      await myStream.next('location', (e) => e.location);
      await sleep(200);
      const idsIn = (stream) =>
        new Set(stream.events.filter((e) => e.type !== 'heartbeat').map((e) => e.data.orderId));
      assert.deepEqual([...idsIn(myStream)], [mine.order.id]);
      assert.deepEqual([...idsIn(theirStream)], [theirs.order.id]);
      assert.equal(myStream.of('status').length, 0);
      const latitudes = (stream) => stream.of('location').map((e) => e.location.latitude);
      assert.ok(latitudes(myStream).every((lat) => lat < metersAway(900).latitude));
      assert.ok(latitudes(theirStream).every((lat) => lat > metersAway(900).latitude || lat === metersAway(500).latitude));
    });

    await test('two orders of one rider each get the location under their own order ID', async () => {
      const rider = await createRider({ maxCapacity: 2 });
      const first = await createTrackedOrder({ rider });
      const second = await createTrackedOrder({ rider });
      const streams = [await openStream(first.order), await openStream(second.order)];
      await move(rider, metersAway(300));
      const events = await Promise.all(
        streams.map((s) => s.next('location', (e) => e.location.latitude === metersAway(300).latitude)),
      );
      assert.deepEqual(events.map((e) => e.orderId), [first.order.id, second.order.id]);
      const eta = await streams[0].next('eta', (e) => e.eta.isAvailable);
      assert.equal(eta.eta.isApproximate, true, 'other stops are not part of the route');
      // The first order's end must not cut off the second.
      await setDelivery(first.order, rider, 'PICKED_UP');
      await setDelivery(first.order, rider, 'DELIVERED');
      await streams[0].next('end');
      await move(rider, metersAway(200));
      await streams[1].next('location', (e) => e.location.latitude === metersAway(200).latitude);
    });

    // -----------------------------------------------------------------------
    // Connections
    // -----------------------------------------------------------------------

    await test('disconnected clients release their Redis subscriptions', async () => {
      const { order } = await createTrackedOrder();
      const subscribed = async () => (await redis.pubsub('CHANNELS', 'tracking:*')).length;
      const riderChannels = async () => (await redis.pubsub('CHANNELS', 'riders:location-updates:*')).length;
      const streams = await Promise.all([openStream(order), openStream(order), openStream(order)]);
      assert.deepEqual(
        [getTrackingStreamStats().topics, await subscribed(), await riderChannels()],
        [1, 1, 1],
        'three viewers share one subscription per channel',
      );
      streams[0].close();
      await waitFor(() => getTrackingStreamStats().streams === 2, 'one stream gone');
      assert.equal(await subscribed(), 1);
      streams[1].close();
      streams[2].close();
      await waitFor(async () => (await subscribed()) + (await riderChannels()) === 0, 'unsubscribed');
    });

    await test('clients that connect and leave at once leak nothing', async () => {
      const { order } = await createTrackedOrder();
      await Promise.all(
        Array.from({ length: 40 }, async (_, i) => {
          const request = http.get(`${baseUrl}/api/orders/${order.id}/track/stream`, {
            headers: { Authorization: `Bearer ${customer.token}` },
            agent: false,
          });
          request.on('error', () => {});
          await sleep(i);
          request.destroy();
        }),
      );
      await sleep(300);
    });

    await test('streams are limited per user and per server', async () => {
      const { order } = await createTrackedOrder();
      env.trackingMaxStreamsPerUser = 2;
      const first = await openStream(order);
      await openStream(order);
      await assertRefused(openStream(order), 429, 'TOO_MANY_TRACKING_STREAMS');
      first.close();
      await waitFor(() => getTrackingStreamStats().streams === 1, 'slot freed');
      await openStream(order);
      env.trackingMaxStreams = 2;
      await assertRefused(openStream(order, admin), 503, 'TRACKING_BUSY');
    });

    await test('a client that stops reading is disconnected instead of buffered forever', async () => {
      const { order, rider } = await createTrackedOrder();
      const slow = await openStream(order);
      const healthy = await openStream(order);
      slow.response.pause();
      const start = Date.now() - 50_000;
      const filler = 'x'.repeat(20_000);
      for (let i = 0; i < 1_500 && getTrackingStreamStats().streams === 2; i += 1) {
        await publishLocationChange({
          riderId: rider.id,
          ...metersAway(100 + (i % 50)),
          heading: filler,
          speedKmh: null,
          recordedAt: new Date(start + i + 50_000).toISOString(),
        });
      }
      await waitFor(() => getTrackingStreamStats().streams === 1, 'slow client dropped');
      assert.equal(healthy.isEnded, false);
    });

    await test('a stream ends when its token expires or its session is revoked', async () => {
      const { order } = await createTrackedOrder();
      const lifetime = env.jwtAccessExpiresIn;
      const { signAccessToken, verifyAccessToken } = await import('../src/utils/jwt.js');
      const { sid } = verifyAccessToken(customer.token);
      env.jwtAccessExpiresIn = '2s';
      const { token } = signAccessToken({
        userId: customer.userId, roles: ['CUSTOMER'], activeRole: 'CUSTOMER', sessionId: sid,
      });
      env.jwtAccessExpiresIn = lifetime;
      const expiring = await openStream(order, { token });
      assert.equal((await expiring.next('end')).reason, 'TOKEN_EXPIRED');

      env.trackingResyncSec = 0.2;
      const manager = await createActor('ADMIN');
      const revoked = await openStream(order, manager);
      const { revokeUserSession } = await import('../src/services/session.service.js');
      await revokeUserSession(manager.userId, verifyAccessToken(manager.token).sid);
      assert.equal((await revoked.next('end')).reason, 'SESSION_ENDED');
    });

    /** A restaurant account with this staff role at the test restaurant. */
    async function createStaff(staffRole) {
      const user = await createActor('RESTAURANT_OWNER');
      const { id: staffId } = await prisma.restaurantStaff.create({
        data: { restaurantId: restaurant.id, userId: user.userId, staffRole },
      });
      return { ...user, staffId };
    }

    /**
     * Opens a stream for a viewer who will lose access and for everyone who must keep it, takes the
     * access away, and proves that only the first stream ends and that nothing more reaches it.
     */
    async function assertOnlyThisViewerIsDropped(loser, revoke) {
      env.trackingResyncSec = 0.2;
      const { order, rider } = await createTrackedOrder();
      const manager = await createStaff('MANAGER');
      const dropped = await openStream(order, loser);
      const kept = [];
      for (const viewer of [customer, rider, owner, admin, manager]) {
        kept.push(await openStream(order, viewer));
      }
      await move(rider, metersAway(450));
      for (const stream of [dropped, ...kept]) {
        await stream.next('location', (e) => e.location.latitude === metersAway(450).latitude);
      }

      await revoke();
      assert.equal((await dropped.next('end')).reason, 'ACCESS_ENDED');
      await waitFor(() => dropped.isEnded, 'connection closed');
      const received = dropped.events.length;
      assert.equal(dropped.events.at(-1).type, 'end');

      await move(rider, metersAway(440));
      await setDelivery(order, rider, 'PICKED_UP');
      for (const stream of kept) {
        await stream.next('location', (e) => e.location.latitude === metersAway(440).latitude);
        await stream.next('status', (e) => e.status === 'PICKED_UP');
        await stream.next('eta', (e) => Math.abs(e.eta.remainingSeconds - RIDER_TO_CUSTOMER_SEC) <= 3);
        assert.equal(stream.isEnded, false);
        assert.equal(stream.of('end').length, 0);
      }
      assert.equal(dropped.events.length, received, 'nothing after the end event');
      await assert.rejects(openStream(order, loser), (err) => [401, 403].includes(err.status));
    }

    await test('active staff and every other permitted viewer keep access through many rechecks', async () => {
      env.trackingResyncSec = 0.1;
      const { order, rider } = await createTrackedOrder();
      const viewers = [await createStaff('MANAGER'), await createStaff('ORDER_OPERATOR'), owner, customer, rider, admin];
      const streams = [];
      for (const viewer of viewers) streams.push(await openStream(order, viewer));
      const findStaff = prisma.restaurantStaff.findUnique;
      let staffChecks = 0;
      prisma.restaurantStaff.findUnique = (...args) => {
        staffChecks += 1;
        return findStaff.apply(prisma.restaurantStaff, args);
      };
      try {
        await waitFor(() => staffChecks >= 10, 'five rechecks of two staff members');
      } finally {
        prisma.restaurantStaff.findUnique = findStaff;
      }
      await move(rider, metersAway(430));
      for (const stream of streams) {
        await stream.next('location', (e) => e.location.latitude === metersAway(430).latitude);
        assert.equal(stream.of('end').length, 0);
      }
    });

    await test('a manager whose staff entry is removed loses the stream, and nobody else does', async () => {
      const loser = await createStaff('MANAGER');
      await assertOnlyThisViewerIsDropped(loser, () =>
        prisma.restaurantStaff.delete({ where: { id: loser.staffId } }),
      );
    });

    await test('a deactivated staff member loses the stream, and nobody else does', async () => {
      const loser = await createStaff('ORDER_OPERATOR');
      await assertOnlyThisViewerIsDropped(loser, () =>
        prisma.restaurantStaff.update({ where: { id: loser.staffId }, data: { isActive: false } }),
      );
    });

    await test('staff moved to a role that may not see orders lose the stream', async () => {
      const loser = await createStaff('MANAGER');
      await assertOnlyThisViewerIsDropped(loser, () =>
        prisma.restaurantStaff.update({
          where: { id: loser.staffId },
          data: { staffRole: 'MENU_EDITOR' },
        }),
      );
    });

    await test('a disabled account or a removed role loses the stream', async () => {
      const disabled = await createStaff('MANAGER');
      await assertOnlyThisViewerIsDropped(disabled, () =>
        prisma.user.update({ where: { id: disabled.userId }, data: { isActive: false } }),
      );
      const demoted = await createActor('ADMIN');
      await assertOnlyThisViewerIsDropped(demoted, () =>
        prisma.userRole.deleteMany({ where: { userId: demoted.userId, role: 'ADMIN' } }),
      );
    });

    await test('a rider whose assignment is replaced loses the stream, and nobody else does', async () => {
      env.trackingResyncSec = 0.2;
      const { order, rider } = await createTrackedOrder();
      const riderStream = await openStream(order, rider);
      const customerStream = await openStream(order);
      const replacement = await createRider();
      await prisma.deliveryAssignment.updateMany({
        where: { orderId: order.id },
        data: { status: 'REASSIGNED', activeOrderKey: null },
      });
      await prisma.deliveryAssignment.create({
        data: { orderId: order.id, riderProfileId: replacement.id, activeOrderKey: order.id },
      });
      assert.equal((await riderStream.next('end')).reason, 'ACCESS_ENDED');
      await move(replacement, metersAway(420));
      await customerStream.next('location', (e) => e.location?.latitude === metersAway(420).latitude);
      assert.equal(customerStream.of('end').length, 0);
    });

    await test("a check that can't be completed ends no stream, and is repeated", async () => {
      env.trackingResyncSec = 0.2;
      const { order, rider } = await createTrackedOrder();
      const manager = await createStaff('MANAGER');
      const managerStream = await openStream(order, manager);
      const customerStream = await openStream(order);
      const findStaff = prisma.restaurantStaff.findUnique;
      let failures = 0;
      prisma.restaurantStaff.findUnique = async () => {
        failures += 1;
        throw new Error('simulated database error');
      };
      try {
        await waitFor(() => failures >= 2, 'failed checks');
        await setDelivery(order, rider, 'PICKED_UP');
        await customerStream.next('status', (e) => e.status === 'PICKED_UP');
        assert.equal(managerStream.of('end').length + customerStream.of('end').length, 0);
        await prisma.restaurantStaff.delete({ where: { id: manager.staffId } });
      } finally {
        prisma.restaurantStaff.findUnique = findStaff;
      }
      assert.equal((await managerStream.next('end')).reason, 'ACCESS_ENDED');
      assert.equal(customerStream.of('end').length, 0);
    });

    await test('a change whose signal was lost still reaches viewers', async () => {
      env.trackingResyncSec = 0.3;
      const { order, rider } = await createTrackedOrder();
      const stream = await openStream(order);
      await prisma.order.update({ where: { id: order.id }, data: { status: 'PICKED_UP' } });
      await stream.next('status', (e) => e.status === 'PICKED_UP');
      assert.ok(rider);
    });

    await test('cancelled, rejected and delivered orders stop sending the rider', async () => {
      const cancelled = await createTrackedOrder();
      const stream = await openStream(cancelled.order);
      assert.equal((await cancel(cancelled.order, admin)).status, 200);
      await stream.next('status', (e) => e.status === 'CANCELLED');
      assert.equal((await stream.next('end')).reason, 'ORDER_CANCELLED');
      const countBefore = stream.events.length;
      await move(cancelled.rider, metersAway(50));
      await sleep(150);
      assert.equal(stream.events.length, countBefore);

      const rejected = await createOrder('CONFIRMED');
      const rejectedStream = await openStream(rejected);
      assert.equal((await restaurantAction(rejected, 'reject', { reason: 'Closed' })).status, 200);
      assert.equal((await rejectedStream.next('end')).reason, 'ORDER_CANCELLED');

      const delivered = await createTrackedOrder();
      await setDelivery(delivered.order, delivered.rider, 'PICKED_UP');
      await setDelivery(delivered.order, delivered.rider, 'DELIVERED');
      for (const { order } of [cancelled, { order: rejected }, delivered]) {
        const tracking = await getTracking(order);
        assert.deepEqual(
          [tracking.isLive, tracking.rider, tracking.location, tracking.eta.isAvailable, tracking.eta.reason],
          [false, null, null, false, 'ORDER_FINISHED'],
        );
        const late = await openStream(order);
        await late.next('end');
        await waitFor(() => late.isEnded, 'finished order closes at once');
      }
    });

    await test('streams survive a Redis outage and catch up on what they missed', async () => {
      env.trackingResyncSec = 0.5;
      const { order, rider } = await createTrackedOrder();
      const stream = await openStream(order);
      await stream.next('eta', (e) => e.eta.isAvailable);
      redisLink.cut();
      await waitFor(() => redis.status !== 'ready', 'Redis connection lost');
      try {
        assert.deepEqual(outcome(await move(rider, metersAway(300))), [401, 'SESSION_REVOKED']);
        // MySQL still works, so the status keeps flowing. The signal for it can't be published.
        await setDelivery(order, rider, 'PICKED_UP');
        await stream.next('status', (e) => e.status === 'PICKED_UP');
        // Longer than the three attempts after which the shared client used to give up.
        await sleep(4_000);
        assert.equal(stream.isEnded, false);
      } finally {
        redisLink.restore();
      }
      await waitFor(() => redis.status === 'ready', 'Redis connection back', 15_000);
      await waitFor(async () => (await redis.pubsub('CHANNELS', 'tracking:*')).length === 1, 'resubscribed', 15_000);
      assert.equal((await move(rider, metersAway(250))).status, 200);
      await stream.next('location', (e) => e.location.latitude === metersAway(250).latitude);
      await stream.next('eta', (e) => Math.abs(e.eta.remainingSeconds - RIDER_TO_CUSTOMER_SEC) <= 3);
      assert.equal(stream.of('snapshot').length, 1, 'the client never had to reconnect');
    });

    await test('Redis failing after login still gives the status, and says live data is missing', async () => {
      const { order } = await createTrackedOrder();
      const { getTracking: getTrackingDirectly } = await import('../src/services/tracking.service.js');
      redisLink.cut();
      await waitFor(() => redis.status !== 'ready', 'Redis connection lost');
      try {
        const tracking = await getTrackingDirectly({
          orderId: order.id,
          auth: { userId: customer.userId, activeRole: 'CUSTOMER' },
        });
        assert.deepEqual(
          [tracking.status, tracking.location, tracking.locationStatus, tracking.eta.reason],
          ['RIDER_ASSIGNED', null, 'UNAVAILABLE', 'LIVE_DATA_UNAVAILABLE'],
        );
      } finally {
        redisLink.restore();
      }
      await waitFor(() => redis.status === 'ready', 'Redis connection back', 15_000);
      assert.equal((await getTracking(order)).locationStatus, 'FRESH');
    });

    await test('the server can shut down while streams are open', async () => {
      const { order } = await createTrackedOrder();
      const stream = await openStream(order);
      const lifecycle = createServerLifecycle({
        config: { ...env, port: 0 },
        logger: { log() {}, warn() {}, error() {} },
        logEnv: () => {},
        validatePayment: () => {},
        validateRouting: () => {},
        connectMongo: async () => false,
        connectMysql: async () => true,
        connectRedisFn: async () => true,
        disconnectMysql: async () => {},
        disconnectRedisFn: async () => {},
        closeStreams: closeTrackingStreams,
        exitFn: () => {},
      });
      await lifecycle.startServer();
      await lifecycle.shutdown('TEST');
      assert.equal((await stream.next('end')).reason, 'SERVER_SHUTDOWN');
      await waitFor(() => stream.isEnded, 'connection closed');
    });
  },
);
