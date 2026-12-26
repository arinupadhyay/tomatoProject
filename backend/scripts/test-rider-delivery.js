/**
 * Rider pickup, delivery, capacity and availability tests, over HTTP and directly on the services.
 * How to run them safely: see scripts/lib/isolatedStores.js.
 */
import { metersAway, runWithHarness } from './lib/riderTestHarness.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { updateDeliveryStatus } from '../src/services/delivery.service.js';
import {
  acceptOffer,
  dispatchOrder,
  expireOffer,
  listRiderOffers,
  rejectOffer,
} from '../src/services/dispatch.service.js';
import { processDispatchBatch } from '../src/services/dispatchWorker.service.js';
import { cancelOrder } from '../src/services/order.service.js';
import { updateRiderAvailability } from '../src/services/rider.service.js';
import { recordRiderLocation } from '../src/services/riderLocation.service.js';
import { createServerLifecycle } from '../src/server.js';
import { env } from '../src/config/env.js';

const RACE_ROUNDS = 20;

await runWithHarness(
  'rider delivery',
  async ({
    prisma,
    test,
    api,
    createRider,
    createOrder,
    createOffer,
    createAssignedOrder,
    getOrder,
    getRider,
    makeOverdue,
    assertCapacityConsistent,
    customer,
    owner,
    admin,
    restaurant,
  }) => {
    const setStatus = (order, actor, status) =>
      api('POST', `/api/orders/${order.id}/status`, { token: actor.token, body: { status } });
    const cancel = (order, actor) =>
      api('POST', `/api/orders/${order.id}/cancel`, { token: actor.token, body: { reason: 'Test' } });
    const answer = (rider, offer, action) =>
      api('POST', `/api/riders/${rider.id}/offers/${offer.id}/${action}`, { token: rider.token });
    const setAvailability = (rider, availability) =>
      api('PATCH', `/api/riders/${rider.id}/availability`, { token: rider.token, body: { availability } });
    const suspend = (rider) =>
      api('PATCH', `/api/admin/riders/${rider.id}/verify`, { token: admin.token, body: { action: 'SUSPEND' } });
    const outcome = (res) => [res.status, res.code];

    async function createPickedUpOrder(rider) {
      const order = await createAssignedOrder(rider);
      await updateDeliveryStatus({ orderId: order.id, userId: rider.userId, targetStatus: 'PICKED_UP' });
      return order;
    }

    async function createOffered(rider) {
      const order = await createOrder('SEARCHING_RIDER');
      return { order, offer: await createOffer(order.id, rider.id) };
    }

    /** A finished order holds no active assignment or offer, and has one terminal history row. */
    async function assertCleanlyFinished(orderId, status) {
      const order = await getOrder(orderId);
      assert.equal(order.status, status);
      assert.ok(order.assignments.every((a) => a.activeOrderKey === null && a.status === status));
      assert.ok(order.offers.every((o) => o.activeOrderKey === null && o.status !== 'PENDING'));
      const terminal = order.statusHistory.filter((h) =>
        ['DELIVERED', 'CANCELLED', 'FAILED'].includes(h.toStatus),
      );
      assert.equal(terminal.length, 1);
      return order;
    }

    console.log('Rider lifecycle');

    await test('1. the assigned rider can pick up an order', async () => {
      const rider = await createRider();
      const order = await createAssignedOrder(rider);
      const res = await setStatus(order, rider, 'PICKED_UP');
      assert.equal(res.status, 200);
      assert.equal(res.data.alreadyApplied, false);
      assert.equal(res.data.order.status, 'PICKED_UP');
      assert.equal(res.data.assignment.status, 'PICKED_UP');
      const saved = await getOrder(order.id);
      assert.ok(saved.pickedUpAt);
      assert.deepEqual(saved.assignments[0].pickedUpAt, saved.pickedUpAt);
      assert.equal(saved.assignments[0].activeOrderKey, order.id);
      assert.equal(await assertCapacityConsistent(rider.id), 1);
    });

    await test('2-3. unassigned and other riders cannot pick it up or see it', async () => {
      const rider = await createRider();
      const other = await createRider();
      await createAssignedOrder(other);
      const order = await createAssignedOrder(rider);
      const waiting = await createOrder('SEARCHING_RIDER');
      for (const [target, actor] of [[order, other], [waiting, rider], [{ id: crypto.randomUUID() }, rider]]) {
        const res = await setStatus(target, actor, 'PICKED_UP');
        assert.deepEqual(outcome(res), [404, 'DELIVERY_NOT_FOUND']);
        assert.equal(res.data, undefined);
      }
      assert.equal((await getOrder(order.id)).status, 'RIDER_ASSIGNED');
    });

    await test('4-5. customers, restaurants, admins and anonymous callers are refused', async () => {
      const rider = await createRider();
      const order = await createAssignedOrder(rider);
      for (const actor of [customer, owner, admin]) {
        assert.deepEqual(outcome(await setStatus(order, actor, 'PICKED_UP')), [403, 'FORBIDDEN']);
        assert.deepEqual(outcome(await setStatus(order, actor, 'DELIVERED')), [403, 'FORBIDDEN']);
      }
      assert.equal((await setStatus(order, {}, 'PICKED_UP')).status, 401);
      for (const status of ['CANCELLED', 'RIDER_ASSIGNED', 'OUT_FOR_DELIVERY', undefined]) {
        assert.deepEqual(outcome(await setStatus(order, rider, status)), [400, 'VALIDATION_ERROR']);
      }
      const spoofed = await api('POST', `/api/orders/${order.id}/status`, {
        token: rider.token,
        body: { status: 'PICKED_UP', riderId: rider.id },
      });
      assert.equal(spoofed.status, 400, 'rider IDs in the body are not accepted');
    });

    await test('6, 10, 11, 13. delivering ends the assignment, frees one slot and records history', async () => {
      const rider = await createRider({ maxCapacity: 2 });
      const kept = await createAssignedOrder(rider);
      const order = await createAssignedOrder(rider);
      assert.equal((await setStatus(order, rider, 'PICKED_UP')).status, 200);
      const res = await setStatus(order, rider, 'DELIVERED');
      assert.equal(res.status, 200);
      assert.equal(res.data.order.status, 'DELIVERED');

      const saved = await assertCleanlyFinished(order.id, 'DELIVERED');
      assert.ok(saved.deliveredAt);
      assert.deepEqual(saved.assignments[0].deliveredAt, saved.deliveredAt);
      assert.deepEqual(
        saved.statusHistory.slice(-2).map((h) => [h.fromStatus, h.toStatus, h.actorRole, h.actorUserId]),
        [
          ['RIDER_ASSIGNED', 'PICKED_UP', 'RIDER', rider.userId],
          ['PICKED_UP', 'DELIVERED', 'RIDER', rider.userId],
        ],
      );
      assert.equal(await assertCapacityConsistent(rider.id), 1);
      assert.equal((await getOrder(kept.id)).assignments[0].activeOrderKey, kept.id);
    });

    await test('7-8. not before pickup, and never for another rider', async () => {
      const rider = await createRider();
      const other = await createRider();
      const order = await createAssignedOrder(rider);
      assert.deepEqual(outcome(await setStatus(order, rider, 'DELIVERED')), [409, 'INVALID_ORDER_TRANSITION']);
      await setStatus(order, rider, 'PICKED_UP');
      assert.deepEqual(outcome(await setStatus(order, other, 'DELIVERED')), [404, 'DELIVERY_NOT_FOUND']);
      assert.equal((await getOrder(order.id)).status, 'PICKED_UP');
      assert.equal(await assertCapacityConsistent(rider.id), 1);
    });

    await test('9. repeated requests change nothing', async () => {
      const rider = await createRider({ maxCapacity: 2 });
      await createAssignedOrder(rider);
      const order = await createAssignedOrder(rider);
      assert.equal((await setStatus(order, rider, 'PICKED_UP')).data.alreadyApplied, false);
      assert.equal((await setStatus(order, rider, 'PICKED_UP')).data.alreadyApplied, true);
      assert.equal((await setStatus(order, rider, 'DELIVERED')).data.alreadyApplied, false);
      const repeat = await setStatus(order, rider, 'DELIVERED');
      assert.deepEqual([repeat.status, repeat.data.alreadyApplied], [200, true]);
      assert.equal(await assertCapacityConsistent(rider.id), 1);
      assert.deepEqual(outcome(await setStatus(order, rider, 'PICKED_UP')), [409, 'ASSIGNMENT_NOT_ACTIVE']);
      await assertCleanlyFinished(order.id, 'DELIVERED');
    });

    await test('a delivered rider is offered the next order', async () => {
      const rider = await createRider();
      const order = await createPickedUpOrder(rider);
      const next = await createOrder();
      assert.equal((await dispatchOrder(next.id)).status, 'NO_ELIGIBLE_RIDER');
      await setStatus(order, rider, 'DELIVERED');
      assert.equal((await dispatchOrder(next.id)).offer.riderProfileId, rider.id);
    });

    console.log('Capacity');

    await test('12. accepting takes one slot', async () => {
      const rider = await createRider({ maxCapacity: 3 });
      const { offer } = await createOffered(rider);
      assert.equal((await getRider(rider.id)).activeOrderCount, 0, 'an open offer is not a delivery');
      assert.equal((await answer(rider, offer, 'accept')).status, 200);
      assert.equal(await assertCapacityConsistent(rider.id), 1);
    });

    await test('14-15. cancelling frees one slot, once, and ends the delivery for good', async () => {
      const rider = await createRider({ maxCapacity: 3 });
      await createAssignedOrder(rider);
      const cancelled = await createAssignedOrder(rider);
      const failed = await createPickedUpOrder(rider);
      for (const [order, status] of [[cancelled, 'CANCELLED'], [failed, 'FAILED']]) {
        assert.equal((await cancel(order, admin)).status, 200);
        assert.deepEqual(outcome(await cancel(order, admin)), [409, 'ORDER_ALREADY_TERMINAL']);
        await assertCleanlyFinished(order.id, status);
        for (const step of ['PICKED_UP', 'DELIVERED']) {
          assert.deepEqual(outcome(await setStatus(order, rider, step)), [409, 'ASSIGNMENT_NOT_ACTIVE']);
        }
      }
      assert.equal(await assertCapacityConsistent(rider.id), 1);
    });

    await test('a delivered order cannot be cancelled', async () => {
      const rider = await createRider();
      const order = await createPickedUpOrder(rider);
      await setStatus(order, rider, 'DELIVERED');
      for (const actor of [customer, admin, owner]) {
        assert.equal((await cancel(order, actor)).status, 409);
      }
      await assertCleanlyFinished(order.id, 'DELIVERED');
    });

    await test('16-17. rejecting or missing an offer leaves active deliveries counted', async () => {
      const rider = await createRider({ maxCapacity: 3 });
      await createAssignedOrder(rider);
      const rejected = await createOffered(rider);
      assert.equal((await answer(rider, rejected.offer, 'reject')).status, 200);
      const missed = await createOffered(rider);
      await makeOverdue(missed.offer.id);
      assert.equal((await processDispatchBatch()).expiredOffers, 1);
      assert.equal(await assertCapacityConsistent(rider.id), 1);
    });

    await test('18. a wrong count fails the request, changes nothing and never goes negative', async () => {
      for (const wrongCount of [0, 2]) {
        const rider = await createRider({ maxCapacity: 3 });
        const order = await createPickedUpOrder(rider);
        const { offer } = await createOffered(rider);
        await prisma.riderProfile.update({ where: { id: rider.id }, data: { activeOrderCount: wrongCount } });

        for (const res of [
          await setStatus(order, rider, 'DELIVERED'),
          await cancel(order, admin),
          await answer(rider, offer, 'accept'),
        ]) {
          assert.deepEqual(outcome(res), [500, 'RIDER_CAPACITY_INCONSISTENT']);
        }
        const saved = await getOrder(order.id);
        assert.equal(saved.status, 'PICKED_UP');
        assert.equal(saved.assignments[0].activeOrderKey, order.id);
        assert.equal((await getOrder(offer.orderId)).status, 'SEARCHING_RIDER');
        assert.equal((await getRider(rider.id)).activeOrderCount, wrongCount);

        await prisma.riderProfile.update({ where: { id: rider.id }, data: { activeOrderCount: 1 } });
        assert.equal((await setStatus(order, rider, 'DELIVERED')).status, 200, 'works once corrected');
        assert.equal(await assertCapacityConsistent(rider.id), 0);
      }
      const rider = await createRider();
      await assert.rejects(
        prisma.riderProfile.update({ where: { id: rider.id }, data: { activeOrderCount: -1 } }),
        /chk_rider_capacity/,
      );
    });

    await test('19. a failure on the last write rolls everything back', async () => {
      const rider = await createRider();
      const order = await createPickedUpOrder(rider);
      const original = prisma.$transaction;
      const failHistoryWrite = (work, ...rest) =>
        original.call(
          prisma,
          (tx) =>
            work(
              new Proxy(tx, {
                get(target, prop) {
                  if (prop === 'orderStatusHistory') {
                    return { create: async () => { throw new Error('Simulated history failure'); } };
                  }
                  const value = target[prop];
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              }),
            ),
          ...rest,
        );
      prisma.$transaction = failHistoryWrite;
      try {
        assert.equal((await setStatus(order, rider, 'DELIVERED')).status, 500);
        assert.equal((await cancel(order, admin)).status, 500);
      } finally {
        prisma.$transaction = original;
      }
      const saved = await getOrder(order.id);
      assert.deepEqual([saved.status, saved.deliveredAt], ['PICKED_UP', null]);
      assert.equal(saved.assignments[0].activeOrderKey, order.id);
      assert.equal(saved.assignments[0].deliveredAt, null);
      assert.equal(await assertCapacityConsistent(rider.id), 1);
      assert.equal((await setStatus(order, rider, 'DELIVERED')).status, 200);
      assert.equal(await assertCapacityConsistent(rider.id), 0);
    });

    console.log('Availability');

    for (const [numbers, label, stop, finalAvailability] of [
      ['20, 22, 24', 'going offline', (rider) => setAvailability(rider, 'OFFLINE'), 'OFFLINE'],
      ['21, 23, 25', 'being suspended', suspend, 'SUSPENDED'],
    ]) {
      await test(`${numbers}. ${label} withdraws offers and keeps accepted deliveries`, async () => {
        const rider = await createRider({ maxCapacity: 4 });
        const active = await createAssignedOrder(rider);
        const offered = [await createOffered(rider), await createOffered(rider)];

        const res = await stop(rider);
        assert.equal(res.status, 200);
        assert.equal(res.data.withdrawnOffers, 2);
        for (const { order, offer } of offered) {
          const saved = await getOrder(order.id);
          assert.equal(saved.status, 'SEARCHING_RIDER');
          assert.deepEqual([saved.offers[0].status, saved.offers[0].activeOrderKey], ['CANCELLED', null]);
          assert.deepEqual(outcome(await answer(rider, offer, 'accept')), [409, 'OFFER_NOT_PENDING']);
        }

        const replacement = await createRider({ maxCapacity: 4 });
        const pass = await processDispatchBatch();
        assert.deepEqual([pass.offered, pass.errors.length], [2, 0]);
        const newOffer = (await getOrder(offered[0].order.id)).offers[1];
        assert.equal(newOffer.riderProfileId, replacement.id);

        assert.equal((await getOrder(active.id)).status, 'RIDER_ASSIGNED');
        assert.equal(await assertCapacityConsistent(rider.id), 1);
        assert.equal((await setStatus(active, rider, 'PICKED_UP')).status, 200);
        assert.equal((await setStatus(active, rider, 'DELIVERED')).status, 200);
        assert.equal(await assertCapacityConsistent(rider.id), 0);
        assert.equal((await getRider(rider.id)).availability, finalAvailability, 'delivery leaves it alone');
      });
    }

    await test('a rider who stopped cannot accept even an offer that was left open', async () => {
      for (const [data, code] of [
        [{ availability: 'OFFLINE' }, 'RIDER_NOT_AVAILABLE'],
        [{ availability: 'SUSPENDED', isVerified: false }, 'RIDER_NOT_VERIFIED'],
      ]) {
        const rider = await createRider();
        const { offer } = await createOffered(rider);
        await prisma.riderProfile.update({ where: { id: rider.id }, data });
        assert.equal((await answer(rider, offer, 'accept')).code, code);
      }
    });

    console.log(`Races (${RACE_ROUNDS} rounds each)`);

    /** Runs both sides with a small shifting delay, so each side gets to go first. */
    async function race(name, setup, sides, check) {
      const wins = [0, 0];
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const context = await setup();
        const offset = (round % 10) - 4.5;
        const results = await Promise.all(
          sides.map(async (side, index) => {
            await sleep(Math.max(0, index === 0 ? offset : -offset));
            return side(context);
          }),
        );
        for (const res of results) {
          assert.ok(res.status < 500, `${name}: ${res.status} ${res.code}`);
        }
        const winner = await check(context, results);
        wins[winner] += 1;
      }
      console.log(`     (first side won ${wins[0]}, second side ${wins[1]})`);
    }

    await test('26. delivery against cancellation: one terminal result', async () => {
      await race(
        'deliver/cancel',
        async () => {
          const rider = await createRider();
          return { rider, order: await createPickedUpOrder(rider) };
        },
        [
          ({ order, rider }) => setStatus(order, rider, 'DELIVERED'),
          ({ order }) => cancel(order, admin),
        ],
        async ({ order, rider }, [delivered, cancelled]) => {
          assert.deepEqual([delivered.status, cancelled.status].sort(), [200, 409]);
          const winner = delivered.status === 200 ? 0 : 1;
          await assertCleanlyFinished(order.id, ['DELIVERED', 'FAILED'][winner]);
          assert.equal(await assertCapacityConsistent(rider.id), 0);
          return winner;
        },
      );
    });

    await test('pickup against admin cancellation, with a customer cancelling too', async () => {
      await race(
        'pickup/cancel',
        async () => {
          const rider = await createRider();
          return { rider, order: await createAssignedOrder(rider) };
        },
        [
          ({ order, rider }) => setStatus(order, rider, 'PICKED_UP'),
          async ({ order }) => (await Promise.all([cancel(order, admin), cancel(order, customer)]))[0],
        ],
        async ({ order, rider }, [picked, cancelled]) => {
          assert.equal(cancelled.status, 200, 'an admin may cancel before or after pickup');
          await assertCleanlyFinished(order.id, picked.status === 200 ? 'FAILED' : 'CANCELLED');
          assert.equal(await assertCapacityConsistent(rider.id), 0);
          return picked.status === 200 ? 0 : 1;
        },
      );
    });

    await test('27. simultaneous DELIVERED and simultaneous cancel requests free one slot', async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const rider = await createRider({ maxCapacity: 3 });
        await createAssignedOrder(rider);
        const delivered = await createPickedUpOrder(rider);
        const repeats = await Promise.all(
          Array.from({ length: 4 }, () =>
            updateDeliveryStatus({ orderId: delivered.id, userId: rider.userId, targetStatus: 'DELIVERED' }),
          ),
        );
        assert.equal(repeats.filter((r) => !r.alreadyApplied).length, 1);
        await assertCleanlyFinished(delivered.id, 'DELIVERED');
        assert.equal(await assertCapacityConsistent(rider.id), 1);

        const cancelled = await createAssignedOrder(rider);
        const cancels = await Promise.all([cancel(cancelled, admin), cancel(cancelled, admin)]);
        assert.deepEqual(cancels.map((r) => r.status).sort(), [200, 409]);
        await assertCleanlyFinished(cancelled.id, 'CANCELLED');
        assert.equal(await assertCapacityConsistent(rider.id), 1);
      }
    });

    for (const [number, label, stop] of [
      [28, 'going offline', (rider) => setAvailability(rider, 'OFFLINE')],
      [29, 'suspension', suspend],
    ]) {
      await test(`${number}. acceptance against ${label}: accepted first, or not at all`, async () => {
        await race(
          `accept/${label}`,
          async () => {
            const rider = await createRider();
            return { rider, ...(await createOffered(rider)) };
          },
          [({ rider, offer }) => answer(rider, offer, 'accept'), ({ rider }) => stop(rider)],
          async ({ rider, order }, [accepted, stopped]) => {
            assert.equal(stopped.status, 200);
            const saved = await getOrder(order.id);
            const active = await assertCapacityConsistent(rider.id);
            if (accepted.status === 200) {
              assert.equal(stopped.data.withdrawnOffers, 0);
              assert.deepEqual([saved.status, saved.offers[0].status, active], ['RIDER_ASSIGNED', 'ACCEPTED', 1]);
              return 0;
            }
            assert.equal(stopped.data.withdrawnOffers, 1);
            assert.deepEqual([saved.status, saved.offers[0].status, active], ['SEARCHING_RIDER', 'CANCELLED', 0]);
            assert.equal(saved.assignments.length, 0);
            return 1;
          },
        );
      });
    }

    await test('30. acceptance against worker expiry: one of them takes the offer', async () => {
      const wins = [0, 0];
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const rider = await createRider();
        const { order, offer } = await createOffered(rider);
        await prisma.deliveryOffer.update({
          where: { id: offer.id },
          data: { offeredAt: new Date(Date.now() - 30_000), expiresAt: new Date(Date.now() + 12) },
        });
        const [accepted] = await Promise.allSettled([
          sleep(round % 15).then(() =>
            acceptOffer({ riderId: rider.id, offerId: offer.id, actorUserId: rider.userId }),
          ),
          (async () => {
            for (let i = 0; i < 25; i += 1) {
              await expireOffer({ offerId: offer.id, orderId: order.id, riderProfileId: rider.id });
              await sleep(1);
            }
          })(),
        ]);
        const saved = await getOrder(order.id);
        const active = await assertCapacityConsistent(rider.id);
        if (accepted.status === 'fulfilled') {
          wins[0] += 1;
          assert.deepEqual([saved.status, saved.offers[0].status, active], ['RIDER_ASSIGNED', 'ACCEPTED', 1]);
        } else {
          wins[1] += 1;
          assert.equal(accepted.reason.code, 'OFFER_EXPIRED');
          assert.deepEqual([saved.status, saved.offers[0].status, active], ['SEARCHING_RIDER', 'EXPIRED', 0]);
        }
      }
      console.log(`     (accept won ${wins[0]}, expiry won ${wins[1]})`);
    });

    await test('delivery against going offline and suspension: the delivery always completes', async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const rider = await createRider();
        const order = await createPickedUpOrder(rider);
        const results = await Promise.all([
          setStatus(order, rider, 'DELIVERED'),
          round % 2 ? setAvailability(rider, 'OFFLINE') : suspend(rider),
        ]);
        assert.deepEqual(results.map((r) => r.status), [200, 200]);
        await assertCleanlyFinished(order.id, 'DELIVERED');
        assert.equal(await assertCapacityConsistent(rider.id), 0);
        assert.equal((await getRider(rider.id)).availability, round % 2 ? 'OFFLINE' : 'SUSPENDED');
      }
    });

    await test('restaurant rejection against dispatch starting', async () => {
      const rejectOrder = (order) =>
        api('POST', `/api/restaurants/${restaurant.id}/orders/${order.id}/reject`, {
          token: owner.token,
          body: { reason: 'Kitchen closed' },
        });
      await race(
        'reject/dispatch',
        async () => ({ rider: await createRider(), order: await createOrder() }),
        [
          ({ order }) => rejectOrder(order),
          async ({ order }) => {
            await sleep(4);
            return { status: 200, result: await dispatchOrder(order.id) };
          },
        ],
        async ({ order }, [rejected]) => {
          if (rejected.status === 200) {
            await assertCleanlyFinished(order.id, 'CANCELLED');
            return 0;
          }
          assert.deepEqual(outcome(rejected), [409, 'CANCELLATION_NOT_ALLOWED']);
          assert.equal((await getOrder(order.id)).status, 'SEARCHING_RIDER');
          return 1;
        },
      );
    });

    await test('mixed traffic on shared riders keeps every count right', async () => {
      const riders = await Promise.all(Array.from({ length: 4 }, () => createRider({ maxCapacity: 3 })));
      const orders = await Promise.all(Array.from({ length: 24 }, () => createOrder()));
      const unexpected = [];
      let calls = 0;
      // Services are called directly, because this many requests would hit the API rate limit.
      const attempt = async (work) => {
        calls += 1;
        await work.catch((err) => {
          if (!(err.statusCode < 500)) unexpected.push(err);
        });
      };
      const stopAt = Date.now() + 2_000;

      const actAsRider = async (rider, index) => {
        for (let turn = index; Date.now() < stopAt; turn += 1) {
          const identity = { riderId: rider.id, actorUserId: rider.userId };
          const { offers } = await listRiderOffers({ riderId: rider.id });
          for (const { id: offerId } of offers) {
            const respond = turn % 5 === 0 ? rejectOffer : acceptOffer;
            await attempt(respond({ ...identity, offerId }));
          }
          const active = await prisma.deliveryAssignment.findMany({
            where: { riderProfileId: rider.id, activeOrderKey: { not: null } },
          });
          for (const { orderId } of active) {
            const step = (targetStatus) =>
              attempt(updateDeliveryStatus({ orderId, userId: rider.userId, targetStatus }));
            const cancelNow = turn % 7 === 0;
            await Promise.all([
              step('PICKED_UP'),
              cancelNow && attempt(cancelOrder({ orderId, auth: { userId: admin.userId, activeRole: 'ADMIN' } })),
            ]);
            await Promise.all([step('DELIVERED'), step('DELIVERED')]);
          }
          if (turn % 6 === 0) {
            await attempt(updateRiderAvailability({ riderId: rider.id, availability: 'OFFLINE' }));
            await attempt(updateRiderAvailability({ riderId: rider.id, availability: 'AVAILABLE' }));
            await recordRiderLocation({ riderId: rider.id, ...metersAway(500) });
          }
          await sleep(5);
        }
      };
      const actAsWorker = async () => {
        while (Date.now() < stopAt) {
          unexpected.push(...(await processDispatchBatch()).errors);
          await sleep(5);
        }
      };
      await Promise.all([...riders.map(actAsRider), actAsWorker(), actAsWorker()]);
      assert.deepEqual(unexpected, []);
      for (const rider of riders) await assertCapacityConsistent(rider.id);
      const finished = await Promise.all(orders.map((order) => getOrder(order.id)));
      for (const order of finished) {
        const active = order.assignments.filter((a) => a.activeOrderKey !== null).length;
        const expected = ['RIDER_ASSIGNED', 'PICKED_UP'].includes(order.status) ? 1 : 0;
        assert.equal(active, expected, `${order.status} with ${active} active assignments`);
      }
      const delivered = finished.filter((order) => order.status === 'DELIVERED').length;
      assert.ok(delivered > 0);
      console.log(`     (${calls} calls, ${delivered} of ${orders.length} orders delivered)`);
    });

    console.log('Worker startup failure');

    await test('a failed startup stops the dispatch worker and closes the connections', async () => {
      const events = [];
      const record = (event) => async () => { events.push(event); };
      const lifecycle = createServerLifecycle({
        config: { ...env, nodeEnv: 'development', port: 0 },
        logger: { log() {}, warn() {}, error() {} },
        logEnv: () => {},
        validatePayment: () => {},
        validateRouting: () => {},
        connectMongo: async () => true,
        connectMysql: async () => true,
        connectRedisFn: async () => true,
        disconnectMongo: record('close:mongo'),
        disconnectMysql: record('close:mysql'),
        disconnectRedisFn: record('close:redis'),
        startRefund: () => ({ stop: record('stop:refund') }),
        startRouting: () => ({ stop: record('stop:routing') }),
        startDispatch: () => ({ stop: record('stop:dispatch') }),
        expressApp: { listen: () => { throw new Error('port in use'); } },
        exitFn: () => {},
      });
      await assert.rejects(lifecycle.startServer(), /port in use/);
      assert.ok(events.indexOf('stop:dispatch') >= 0);
      assert.ok(events.indexOf('stop:dispatch') < events.indexOf('close:mysql'));
      assert.equal(lifecycle.getState().hasDispatchWorker, false);
    });
  },
);
