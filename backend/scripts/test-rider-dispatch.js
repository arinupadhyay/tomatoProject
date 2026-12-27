/**
 * Rider location, dispatch and offer tests, over HTTP and directly on the services.
 * How to run them safely: see scripts/lib/isolatedStores.js.
 */
import { RESTAURANT, metersAway, runWithHarness } from './lib/riderTestHarness.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { env, validateDispatchConfig } from '../src/config/env.js';
import { createServerLifecycle } from '../src/server.js';
import {
  acceptOffer,
  dispatchOrder,
  expireOffer,
  rejectOffer,
} from '../src/services/dispatch.service.js';
import { processDispatchBatch, startDispatchWorker } from '../src/services/dispatchWorker.service.js';
import {
  RIDER_LOCATION_CHANNEL,
  findNearbyRiders,
  getRiderLocation,
  isRiderLocationFresh,
  recordRiderLocation,
} from '../src/services/riderLocation.service.js';

const RACE_ROUNDS = 15;

await runWithHarness(
  'rider location and dispatch',
  async ({
    prisma,
    redis,
    test,
    api,
    resetDispatchState,
    createRider,
    createOrder,
    createOffer,
    getOrder,
    getRider,
    makeOverdue,
    waitFor,
    assertCapacityConsistent,
    assertOneWinner,
    customer,
    owner,
    admin,
    restaurant,
  }) => {
    const offerPath = (rider, offerId, action) => `/api/riders/${rider.id}/offers/${offerId}/${action}`;

    console.log('Rider location');

    await test('valid GPS update is stored, refreshes the heartbeat and is published', async () => {
      const rider = await createRider({ at: null });
      const subscriber = redis.duplicate();
      const messages = [];
      try {
        await subscriber.subscribe(RIDER_LOCATION_CHANNEL);
        subscriber.on('message', (_channel, message) => messages.push(JSON.parse(message)));

        const recordedAt = new Date(Date.now() - 2_000).toISOString();
        const res = await api('POST', `/api/riders/${rider.id}/location`, {
          token: rider.token,
          body: { ...metersAway(400), heading: 90, speed: 25.5, timestamp: recordedAt },
        });
        assert.equal(res.status, 200);

        const stored = await getRiderLocation(rider.id);
        assert.equal(stored.latitude, metersAway(400).latitude);
        assert.equal(stored.heading, 90);
        assert.equal(stored.speedKmh, 25.5);
        assert.equal(stored.recordedAt, recordedAt);
        assert.ok(new Date(stored.lastUpdatedAt) > new Date(recordedAt));
        assert.equal(stored.isFresh, true);

        const ttl = await redis.ttl(`riders:heartbeat:${rider.id}`);
        assert.ok(ttl > 55 && ttl <= 60, `heartbeat TTL was ${ttl}`);
        const [nearby] = await findNearbyRiders({ ...RESTAURANT, radiusMeters: 1000 });
        assert.equal(nearby.riderId, rider.id);
        assert.ok(Math.abs(nearby.distanceMeters - 400) <= 5);

        await waitFor(() => messages.length > 0, 'location message');
        assert.equal(messages[0].riderId, rider.id);
      } finally {
        subscriber.disconnect();
      }
    });

    await test('invalid coordinates, heading, speed and timestamps are rejected', async () => {
      const rider = await createRider({ at: null });
      const send = (body) => api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body });
      assert.equal((await send({ latitude: 91, longitude: 77 })).code, 'INVALID_COORDINATES');
      assert.equal((await send({ latitude: 12, longitude: 181 })).code, 'INVALID_COORDINATES');
      assert.equal((await send({ latitude: 89, longitude: 77 })).code, 'INVALID_COORDINATES');
      assert.equal((await send({ longitude: 77 })).code, 'VALIDATION_ERROR');
      assert.equal((await send({ latitude: '12', longitude: 77 })).code, 'VALIDATION_ERROR');
      for (const body of [{ lat: 12 }, { lat: 12, longitude: 77 }, { ...RESTAURANT, lat: 12, lng: 77 }]) {
        assert.equal((await send(body)).code, 'VALIDATION_ERROR', JSON.stringify(body));
      }
      assert.equal((await send({ lat: 91, lng: 77 })).code, 'INVALID_COORDINATES');
      assert.equal((await send({ ...RESTAURANT, heading: 361 })).code, 'VALIDATION_ERROR');
      assert.equal((await send({ ...RESTAURANT, speed: -1 })).code, 'VALIDATION_ERROR');
      assert.equal((await send({ ...RESTAURANT, timestamp: 'yesterday' })).code, 'VALIDATION_ERROR');
      assert.equal(
        (await send({ ...RESTAURANT, timestamp: Date.now() + 60_000 })).code,
        'INVALID_TIMESTAMP',
      );
      assert.equal(await getRiderLocation(rider.id), null);
    });

    await test('stale GPS updates never replace a newer position', async () => {
      const rider = await createRider({ at: null });
      const now = Date.now();
      const send = (at, timestamp) =>
        api('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: { ...at, timestamp } });
      assert.equal((await send(metersAway(100), now - 1_000)).status, 200);
      const older = await send(metersAway(900), now - 5_000);
      assert.deepEqual([older.status, older.code], [409, 'STALE_LOCATION']);
      const tooOld = await send(metersAway(900), now - 61_000);
      assert.deepEqual([tooOld.status, tooOld.code], [409, 'STALE_LOCATION']);
      assert.equal((await getRiderLocation(rider.id)).latitude, metersAway(100).latitude);

      const times = Array.from({ length: 20 }, (_, i) => now - 900 + i * 10);
      await Promise.allSettled(
        times
          .toSorted(() => Math.random() - 0.5)
          .map((timestamp) => recordRiderLocation({ riderId: rider.id, ...RESTAURANT, timestamp })),
      );
      assert.equal(new Date((await getRiderLocation(rider.id)).recordedAt).getTime(), times.at(-1));
    });

    await test('only the rider who owns the profile can use its endpoints', async () => {
      const rider = await createRider();
      const other = await createRider();
      const path = `/api/riders/${rider.id}/location`;
      assert.equal((await api('POST', path, { body: RESTAURANT })).status, 401);
      assert.equal((await api('POST', path, { token: other.token, body: RESTAURANT })).status, 403);
      assert.equal((await api('POST', path, { token: customer.token, body: RESTAURANT })).status, 403);
      assert.equal((await api('POST', path, { token: admin.token, body: RESTAURANT })).status, 403);
      const availability = { token: other.token, body: { availability: 'OFFLINE' } };
      assert.equal((await api('PATCH', `/api/riders/${rider.id}/availability`, availability)).status, 403);
      assert.equal((await api('GET', `/api/riders/${rider.id}/offers`, { token: other.token })).status, 403);
      const missing = `/api/riders/${crypto.randomUUID()}/location`;
      assert.equal((await api('POST', missing, { token: rider.token, body: RESTAURANT })).status, 404);
    });

    await test('a rider goes offline when the heartbeat expires', async () => {
      env.riderLocationTtlSec = 1;
      const rider = await createRider();
      assert.equal(await isRiderLocationFresh(rider.id), true);
      await sleep(1_200);
      assert.equal(await isRiderLocationFresh(rider.id), false);
      assert.equal((await getRiderLocation(rider.id)).isFresh, false);
      assert.deepEqual(await findNearbyRiders({ ...RESTAURANT, radiusMeters: 5000 }), []);
      assert.equal(await redis.zcard('riders:geo'), 0, 'silent riders are removed from the GEO set');
    });

    console.log('Availability and verification');

    await test('availability rules and admin verification', async () => {
      const rider = await createRider({ isVerified: false, availability: 'OFFLINE' });
      const set = (availability) =>
        api('PATCH', `/api/riders/${rider.id}/availability`, { token: rider.token, body: { availability } });
      const verify = (token, action) =>
        api('PATCH', `/api/admin/riders/${rider.id}/verify`, { token, body: { action } });

      assert.equal((await set('AVAILABLE')).code, 'RIDER_NOT_VERIFIED');
      assert.equal((await set('SUSPENDED')).code, 'VALIDATION_ERROR');
      assert.equal((await verify(rider.token, 'APPROVE')).status, 403);
      assert.equal((await verify(owner.token, 'APPROVE')).status, 403);
      assert.equal((await verify(admin.token, 'APPROVE')).data.rider.isVerified, true);
      assert.equal((await verify(admin.token, 'APPROVE')).status, 409);
      assert.equal((await set('AVAILABLE')).data.rider.availability, 'AVAILABLE');

      const order = await createOrder();
      const { offer } = await dispatchOrder(order.id);
      await acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId });
      assert.equal((await set('OFFLINE')).status, 200, 'a delivery in progress does not prevent it');

      assert.equal((await verify(admin.token, 'SUSPEND')).data.rider.availability, 'SUSPENDED');
      assert.equal((await set('AVAILABLE')).code, 'RIDER_SUSPENDED');
      assert.equal((await verify(admin.token, 'APPROVE')).data.rider.availability, 'OFFLINE');
    });

    console.log('Choosing a rider');

    await test('unverified, offline, unavailable, full and inactive riders are excluded', async () => {
      await createRider({ isVerified: false });
      await createRider({ at: null });
      await createRider({ availability: 'OFFLINE' });
      await createRider({ availability: 'BUSY' });
      await createRider({ availability: 'SUSPENDED' });
      await createRider({ activeOrderCount: 1, maxCapacity: 1 });
      const inactive = await createRider();
      await prisma.user.update({ where: { id: inactive.userId }, data: { isActive: false } });

      const order = await createOrder();
      assert.equal((await dispatchOrder(order.id)).status, 'NO_ELIGIBLE_RIDER');
      const waiting = await getOrder(order.id);
      assert.equal(waiting.status, 'SEARCHING_RIDER');
      assert.equal(waiting.offers.length, 0);

      const eligible = await createRider({ at: metersAway(2_000) });
      assert.equal((await dispatchOrder(order.id)).offer.riderProfileId, eligible.id);
    });

    await test('the nearest eligible rider is offered the order', async () => {
      await createRider({ at: metersAway(2_500) });
      const nearest = await createRider({ at: metersAway(700) });
      await createRider({ at: metersAway(300), isVerified: false });
      await createRider({ at: metersAway(1_500) });
      const order = await createOrder();
      const result = await dispatchOrder(order.id);
      assert.equal(result.offer.riderProfileId, nearest.id);
      assert.ok(Math.abs(result.offer.distanceMeters - 700) <= 5);

      const saved = await getOrder(order.id);
      assert.equal(saved.status, 'SEARCHING_RIDER');
      assert.equal(saved.offers[0].activeOrderKey, order.id);
      assert.equal(saved.offers[0].expiresAt - saved.offers[0].offeredAt, 30_000);
      assert.deepEqual(
        saved.statusHistory.map((h) => [h.fromStatus, h.toStatus, h.actorRole]),
        [['READY_FOR_PICKUP', 'SEARCHING_RIDER', 'SYSTEM']],
      );
    });

    await test('the radius widens up to the maximum and no further', async () => {
      const tooFar = await createRider({ at: metersAway(10_500) });
      const order = await createOrder();
      assert.equal((await dispatchOrder(order.id)).status, 'NO_ELIGIBLE_RIDER');
      const far = await createRider({ at: metersAway(6_000) });
      const result = await dispatchOrder(order.id);
      assert.equal(result.offer.riderProfileId, far.id);
      assert.notEqual(result.offer.riderProfileId, tooFar.id);
      assert.equal(result.radiusMeters, 7_000);
      assert.throws(
        () => validateDispatchConfig({ dispatchInitialRadiusM: 5000, dispatchMaxRadiusM: 4000 }),
        /DISPATCH_MAX_RADIUS_M/,
      );
    });

    console.log('Offers');

    await test('restaurant ready -> offer -> accept, over HTTP with the worker running', async () => {
      const rider = await createRider();
      const order = await createOrder('PREPARING');
      const errors = [];
      // The long interval proves that marking the order ready wakes the worker by itself.
      const worker = startDispatchWorker({ intervalMs: 60_000, onError: (err) => errors.push(err) });
      try {
        const ready = await api('POST', `/api/restaurants/${restaurant.id}/orders/${order.id}/ready`, {
          token: owner.token,
        });
        assert.equal(ready.status, 200);
        const listed = await waitFor(async () => {
          const { data } = await api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
          return data.offers.length > 0 && data.offers;
        }, 'offer for the rider');
        assert.equal(listed[0].orderId, order.id);
        assert.equal(listed[0].pickup.name, restaurant.name);
        assert.ok(!JSON.stringify(listed).includes('10 MG Road'), 'no customer address before accepting');

        const accepted = await api('POST', offerPath(rider, listed[0].id, 'accept'), { token: rider.token });
        assert.equal(accepted.status, 200);
        assert.equal(accepted.data.alreadyAccepted, false);
        assert.equal(accepted.data.order.status, 'RIDER_ASSIGNED');
        assert.equal(accepted.data.order.dropoff.address, '10 MG Road, Bengaluru');
      } finally {
        await worker.stop();
      }
      assert.deepEqual(errors, []);

      const saved = await getOrder(order.id);
      assert.equal(saved.status, 'RIDER_ASSIGNED');
      assert.ok(saved.assignedAt);
      assert.equal(saved.offers[0].status, 'ACCEPTED');
      assert.equal(saved.offers[0].activeOrderKey, null);
      assert.equal(saved.assignments.length, 1);
      assert.equal(saved.assignments[0].activeOrderKey, order.id);
      assert.equal(saved.assignments[0].acceptedOfferId, saved.offers[0].id);
      const last = saved.statusHistory.at(-1);
      assert.deepEqual([last.toStatus, last.actorUserId], ['RIDER_ASSIGNED', rider.userId]);
      assert.equal(await assertCapacityConsistent(rider.id), 1);
    });

    await test('only the intended rider can answer an offer', async () => {
      const rider = await createRider();
      const other = await createRider({ at: metersAway(900) });
      const { offer } = await dispatchOrder((await createOrder()).id);
      for (const action of ['accept', 'reject']) {
        const viaOwn = await api('POST', offerPath(other, offer.id, action), { token: other.token });
        assert.equal(viaOwn.code, 'OFFER_NOT_FOUND');
        const viaVictim = await api('POST', offerPath(rider, offer.id, action), { token: other.token });
        assert.equal(viaVictim.status, 403);
      }
      assert.equal((await getOrder(offer.orderId)).offers[0].status, 'PENDING');
    });

    await test('a rejected order goes to the next rider and never back to the first', async () => {
      const first = await createRider({ at: metersAway(200) });
      const second = await createRider({ at: metersAway(800) });
      const order = await createOrder();
      const { offer } = await dispatchOrder(order.id);
      assert.equal(offer.riderProfileId, first.id);

      const path = offerPath(first, offer.id, 'reject');
      assert.equal((await api('POST', path, { token: first.token, body: { reason: 'Too far' } })).status, 200);
      assert.equal((await api('POST', path, { token: first.token })).status, 200, 'repeat is harmless');
      const rejected = (await getOrder(order.id)).offers[0];
      assert.deepEqual(
        [rejected.status, rejected.activeOrderKey, rejected.rejectionReason],
        ['REJECTED', null, 'Too far'],
      );
      const late = await api('POST', offerPath(first, offer.id, 'accept'), { token: first.token });
      assert.equal(late.code, 'OFFER_NOT_PENDING');

      const next = await dispatchOrder(order.id);
      assert.equal(next.offer.riderProfileId, second.id);
      assert.equal(next.offer.attemptNumber, 2);
      await rejectOffer({ riderId: second.id, offerId: next.offer.id });
      assert.equal((await dispatchOrder(order.id)).status, 'NO_ELIGIBLE_RIDER');
      assert.equal(await assertCapacityConsistent(first.id), 0);
    });

    await test('an expired offer cannot be accepted and the worker moves on', async () => {
      const first = await createRider({ at: metersAway(200) });
      const second = await createRider({ at: metersAway(800) });
      const order = await createOrder();
      const { offer } = await dispatchOrder(order.id);
      await makeOverdue(offer.id);

      const late = await api('POST', offerPath(first, offer.id, 'accept'), { token: first.token });
      assert.deepEqual([late.status, late.code], [409, 'OFFER_EXPIRED']);
      const listed = await api('GET', `/api/riders/${first.id}/offers`, { token: first.token });
      assert.deepEqual(listed.data.offers, []);

      const pass = await processDispatchBatch();
      assert.deepEqual([pass.expiredOffers, pass.offered, pass.errors.length], [1, 1, 0]);
      const saved = await getOrder(order.id);
      assert.deepEqual(
        saved.offers.map((o) => [o.status, o.riderProfileId, o.activeOrderKey]),
        [
          ['EXPIRED', first.id, null],
          ['PENDING', second.id, order.id],
        ],
      );
    });

    await test('a rider who became ineligible after the offer cannot accept it', async () => {
      const cases = [
        ['RIDER_NOT_AVAILABLE', (id) => prisma.riderProfile.update({ where: { id }, data: { availability: 'OFFLINE' } })],
        ['RIDER_NOT_VERIFIED', (id) => prisma.riderProfile.update({ where: { id }, data: { isVerified: false } })],
        ['RIDER_AT_CAPACITY', (id) => prisma.riderProfile.update({ where: { id }, data: { activeOrderCount: 1 } })],
        ['RIDER_OFFLINE', (id) => redis.del(`riders:heartbeat:${id}`)],
      ];
      for (const [expectedCode, breakRider] of cases) {
        const rider = await createRider();
        const order = await createOrder('SEARCHING_RIDER');
        const offer = await createOffer(order.id, rider.id);
        await breakRider(rider.id);
        await assert.rejects(
          acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId }),
          { code: expectedCode },
        );
        const saved = await getOrder(order.id);
        assert.equal(saved.status, 'SEARCHING_RIDER');
        assert.equal(saved.offers[0].status, 'PENDING');
        assert.equal(saved.assignments.length, 0);
      }
    });

    console.log(`Concurrency (${RACE_ROUNDS} rounds each)`);

    await test('duplicate accepts create one assignment and use one slot', async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const rider = await createRider({ maxCapacity: 3 });
        const order = await createOrder('SEARCHING_RIDER');
        const offer = await createOffer(order.id, rider.id);
        const results = await Promise.all(
          Array.from({ length: 5 }, () =>
            acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId }),
          ),
        );
        assert.equal(results.filter((r) => !r.alreadyAccepted).length, 1);
        assert.equal(new Set(results.map((r) => r.assignment.id)).size, 1);
        assert.equal(await assertCapacityConsistent(rider.id), 1);
        const history = (await getOrder(order.id)).statusHistory;
        assert.equal(history.filter((h) => h.toStatus === 'RIDER_ASSIGNED').length, 1);
      }
    });

    await test('two riders accepting the same order: one wins', async () => {
      let firstWins = 0;
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        await resetDispatchState();
        const riders = [await createRider(), await createRider()];
        const order = await createOrder('SEARCHING_RIDER');
        const firstOffer = await createOffer(order.id, riders[0].id);
        await assert.rejects(createOffer(order.id, riders[1].id, 2), { code: 'P2002' });

        // The database allows one open offer per order, so the second rider's offer can only
        // open once the first one closes. Race the first accept against exactly that hand-over.
        await makeOverdue(firstOffer.id);
        await prisma.deliveryOffer.update({
          where: { id: firstOffer.id },
          data: { expiresAt: new Date(Date.now() + 8) },
        });
        const accept = (rider, offerId) =>
          acceptOffer({ riderId: rider.id, offerId, actorUserId: rider.userId });
        const results = await Promise.allSettled([
          accept(riders[0], firstOffer.id),
          (async () => {
            await sleep(8);
            await waitFor(async () => {
              await expireOffer({
                offerId: firstOffer.id,
                orderId: order.id,
                riderProfileId: riders[0].id,
              });
              const current = await prisma.deliveryOffer.findUnique({ where: { id: firstOffer.id } });
              return current.status !== 'PENDING';
            }, 'first offer to close');
            // Like the worker's next pass, try again while the losing accept still holds the order.
            const offer = await waitFor(async () => {
              const result = await dispatchOrder(order.id);
              const { status } = await getOrder(order.id);
              return result.offer || (status !== 'SEARCHING_RIDER' && { id: null });
            }, 'second offer or an assigned order');
            if (!offer.id) throw Object.assign(new Error('taken'), { code: 'NO_OFFER' });
            return accept(riders[1], offer.id);
          })(),
        ]);
        assertOneWinner(results, ['OFFER_EXPIRED', 'NO_OFFER']);
        if (results[0].status === 'fulfilled') firstWins += 1;
        const saved = await getOrder(order.id);
        assert.equal(saved.assignments.length, 1);
        const total =
          (await assertCapacityConsistent(riders[0].id)) + (await assertCapacityConsistent(riders[1].id));
        assert.equal(total, 1);
      }
      console.log(`     (first rider won ${firstWins} of ${RACE_ROUNDS} rounds)`);
    });

    await test('two orders racing for a rider with one free slot', async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        await resetDispatchState();
        // Accepting: both offers are already open.
        const rider = await createRider({ at: null });
        await recordRiderLocation({ riderId: rider.id, ...metersAway(20_000) });
        const orders = [await createOrder('SEARCHING_RIDER'), await createOrder('SEARCHING_RIDER')];
        const offers = await Promise.all(orders.map((order) => createOffer(order.id, rider.id)));
        const results = await Promise.allSettled(
          offers.map((offer) =>
            acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId }),
          ),
        );
        assertOneWinner(results, ['RIDER_AT_CAPACITY']);
        assert.equal(await assertCapacityConsistent(rider.id), 1);

        // Dispatching: only one of the orders may reserve the slot in the first place.
        const single = await createRider();
        const waiting = [await createOrder(), await createOrder()];
        const dispatched = await Promise.all(waiting.map((order) => dispatchOrder(order.id)));
        assert.deepEqual(dispatched.map((r) => r.status).sort(), ['NO_ELIGIBLE_RIDER', 'OFFERED']);
        const open = { riderProfileId: single.id, status: 'PENDING' };
        assert.equal(await prisma.deliveryOffer.count({ where: open }), 1);
      }
    });

    await test('duplicate dispatch jobs and parallel workers make one offer per order', async () => {
      const riders = await Promise.all(Array.from({ length: 6 }, () => createRider({ maxCapacity: 4 })));
      const orders = [];
      for (let i = 0; i < 20; i += 1) orders.push(await createOrder());
      const passes = await Promise.all(Array.from({ length: 5 }, () => processDispatchBatch({ batchSize: 3 })));
      assert.deepEqual(passes.flatMap((pass) => pass.errors), []);
      await processDispatchBatch();
      for (const order of orders) {
        const saved = await getOrder(order.id);
        assert.equal(saved.offers.length, 1);
        assert.equal(saved.statusHistory.length, 1, 'the search starts once');
      }
      for (const rider of riders) {
        const open = await prisma.deliveryOffer.count({ where: { riderProfileId: rider.id } });
        assert.ok(open <= 4, `rider holds ${open} offers`);
      }
    });

    console.log('Cancellation');

    await test('cancelling releases an open offer, and an assignment with its capacity', async () => {
      const rider = await createRider();
      const cancel = (order, token) =>
        api('POST', `/api/orders/${order.id}/cancel`, { token, body: { reason: 'Changed my mind' } });

      const offered = await createOrder();
      await dispatchOrder(offered.id);
      assert.equal((await cancel(offered, customer.token)).status, 200);
      const afterOffer = await getOrder(offered.id);
      assert.deepEqual(
        [afterOffer.status, afterOffer.offers[0].status, afterOffer.offers[0].activeOrderKey],
        ['CANCELLED', 'CANCELLED', null],
      );

      for (const [status, orderEnd, assignmentEnd] of [
        ['RIDER_ASSIGNED', 'CANCELLED', 'CANCELLED'],
        ['PICKED_UP', 'FAILED', 'FAILED'],
      ]) {
        const order = await createOrder();
        const { offer } = await dispatchOrder(order.id);
        await acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId });
        assert.equal((await getRider(rider.id)).activeOrderCount, 1);
        await prisma.order.update({ where: { id: order.id }, data: { status } });
        assert.equal((await cancel(order, admin.token)).status, 200);
        const saved = await getOrder(order.id);
        assert.equal(saved.status, orderEnd);
        assert.equal(saved.assignments[0].status, assignmentEnd);
        assert.equal(saved.assignments[0].activeOrderKey, null);
        assert.ok(saved.assignments[0].cancelledAt);
        assert.equal(await assertCapacityConsistent(rider.id), 0);
        const retry = acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId });
        await assert.rejects(retry, { code: 'OFFER_NOT_PENDING' });
      }
      assert.equal((await dispatchOrder((await createOrder()).id)).status, 'OFFERED', 'slot is reusable');
    });

    await test('restaurant rejection closes any open offer', async () => {
      const rider = await createRider();
      const order = await createOrder();
      await createOffer(order.id, rider.id);
      const res = await api('POST', `/api/restaurants/${restaurant.id}/orders/${order.id}/reject`, {
        token: owner.token,
        body: { reason: 'Kitchen closed' },
      });
      assert.equal(res.status, 200);
      const saved = await getOrder(order.id);
      assert.deepEqual([saved.status, saved.offers[0].status], ['CANCELLED', 'CANCELLED']);
    });

    await test('accepting while the order is cancelled never leaks capacity', async () => {
      let acceptedFirst = 0;
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const rider = await createRider();
        const order = await createOrder('SEARCHING_RIDER');
        const offer = await createOffer(order.id, rider.id);
        const [accept, cancel] = await Promise.allSettled([
          // Cancelling goes through HTTP and login checks first, so vary the accept's start.
          sleep(round * 2).then(() =>
            acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId }),
          ),
          api('POST', `/api/orders/${order.id}/cancel`, { token: admin.token, body: { reason: 'Race' } }),
        ]);
        assert.equal(cancel.value.status, 200);
        if (accept.status === 'fulfilled') acceptedFirst += 1;
        else assert.equal(accept.reason.code, 'OFFER_NOT_PENDING');
        const saved = await getOrder(order.id);
        assert.equal(saved.status, 'CANCELLED');
        assert.equal(saved.offers[0].activeOrderKey, null);
        assert.equal(await assertCapacityConsistent(rider.id), 0);
      }
      console.log(`     (accept won ${acceptedFirst} of ${RACE_ROUNDS} rounds)`);
    });

    console.log('Worker');

    await test('a restarted worker picks up ready, searching and overdue orders', async () => {
      const before = startDispatchWorker({ intervalMs: 60_000 });
      const slow = await createRider({ at: metersAway(100) });
      const overdue = await createOrder();
      const { offer } = await dispatchOrder(overdue.id);
      await before.stop();
      await before.triggerOnce();

      // While no worker runs: an offer runs out, one order is ready, one was mid-search.
      await makeOverdue(offer.id);
      const ready = await createOrder();
      const searching = await createOrder('SEARCHING_RIDER');
      await prisma.riderProfile.update({ where: { id: slow.id }, data: { availability: 'BUSY' } });
      await createRider({ at: metersAway(500), maxCapacity: 3 });

      const after = startDispatchWorker({ intervalMs: 50 });
      try {
        for (const order of [overdue, ready, searching]) {
          await waitFor(
            async () => (await getOrder(order.id)).offers.some((o) => o.status === 'PENDING'),
            'offer after restart',
          );
        }
      } finally {
        await after.stop();
      }
      assert.equal(after.isRunning(), false);
      assert.equal((await getOrder(overdue.id)).offers[0].status, 'EXPIRED');
    });

    await test('the worker survives a transient database error and retries', async () => {
      await createRider();
      const order = await createOrder();
      const original = prisma.$transaction;
      let failures = 0;
      prisma.$transaction = async (...args) => {
        if (failures < 2) {
          failures += 1;
          throw Object.assign(new Error('Server has closed the connection.'), { code: 'P1017' });
        }
        return original.apply(prisma, args);
      };
      const errors = [];
      const worker = startDispatchWorker({ intervalMs: 50, onError: (err) => errors.push(err) });
      try {
        await waitFor(async () => (await getOrder(order.id)).offers.length === 1, 'offer after errors');
      } finally {
        await worker.stop();
        prisma.$transaction = original;
      }
      assert.equal(failures, 2);
      assert.equal(errors.length, 2);
    });

    await test('orders nobody can take do not block newer ones', async () => {
      const rider = await createRider({ maxCapacity: 1 });
      for (let i = 0; i < 5; i += 1) {
        const stuck = await createOrder('SEARCHING_RIDER');
        const offer = await createOffer(stuck.id, rider.id);
        await rejectOffer({ riderId: rider.id, offerId: offer.id });
      }
      const fresh = await createOrder('SEARCHING_RIDER');
      const pass = await processDispatchBatch({ batchSize: 2 });
      assert.deepEqual([pass.offered, pass.noEligibleRider, pass.errors.length], [1, 5, 0]);
      assert.equal((await getOrder(fresh.id)).offers.length, 1);
    });

    await test('the server starts and drains the dispatch worker with the others', async () => {
      const events = [];
      const fakeWorker = (name) => () => ({ stop: async () => events.push(`stop:${name}`) });
      const lifecycle = createServerLifecycle({
        config: { ...env, nodeEnv: 'development', port: 0 },
        logger: { log() {}, warn() {}, error() {} },
        logEnv: () => {},
        validatePayment: () => {},
        validateRouting: () => {},
        connectMongo: async () => true,
        disconnectMongo: async () => events.push('close:mongo'),
        connectMysql: async () => true,
        disconnectMysql: async () => events.push('close:mysql'),
        connectRedisFn: async () => true,
        disconnectRedisFn: async () => events.push('close:redis'),
        startRefund: fakeWorker('refund'),
        startRouting: fakeWorker('routing'),
        startDispatch: fakeWorker('dispatch'),
        exitFn: (code) => events.push(`exit:${code}`),
      });
      await lifecycle.startServer();
      assert.equal(lifecycle.getState().hasDispatchWorker, true);
      await lifecycle.shutdown('SIGTERM');
      assert.equal(lifecycle.getState().hasDispatchWorker, false);
      assert.ok(events.includes('stop:dispatch'));
      assert.ok(events.indexOf('stop:dispatch') < events.indexOf('close:mysql'));
      assert.equal(events.at(-1), 'exit:0');
    });
  },
);
