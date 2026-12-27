/**
 * The five mandatory API contracts, over HTTP:
 *   POST /api/orders/:id/status, GET /api/riders/:id/offers, GET /api/orders/:id,
 *   POST /api/payments/webhook and POST /api/eval/actors.
 * How to run them safely: see scripts/lib/isolatedStores.js.
 */
import { runWithHarness } from './lib/riderTestHarness.js';
import { connectScratchMongo } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { env, validateEvalConfig } from '../src/config/env.js';
import { MockPaymentGateway } from '../src/gateways/mockPayment.gateway.js';
import { MenuCategory, MenuItem, RestaurantCatalog } from '../src/models/index.js';
import { createServerLifecycle } from '../src/server.js';
import { rejectOffer, updateRiderAndWithdrawOffers } from '../src/services/dispatch.service.js';
import { processDispatchBatch } from '../src/services/dispatchWorker.service.js';
import { findNearbyRiders } from '../src/services/riderLocation.service.js';
import { computeDistanceMeters } from '../src/utils/orderPricing.js';
import { registerSchema } from '../src/validators/auth.validator.js';

const RACE_ROUNDS = 10;
const EVAL_SECRET = crypto.randomBytes(32).toString('hex');
env.paymentProvider = 'mock_gateway';
env.paymentWebhookSecret = crypto.randomBytes(32).toString('hex');

await runWithHarness(
  'API contract',
  async ({
    prisma,
    test: harnessTest,
    api,
    baseUrl,
    createActor,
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
    /** Refund requests and idempotency records are not part of the harness's own cleanup. */
    async function clearPaymentRecords() {
      await prisma.refundRequest.deleteMany({});
      await prisma.idempotencyRecord.deleteMany({});
    }
    const test = (name, fn) =>
      harnessTest(name, async () => {
        try {
          await fn();
        } finally {
          env.evalModeEnabled = false;
          env.evalSecret = '';
          env.paymentWebhookToleranceSec = 300;
          await clearPaymentRecords();
        }
      });

    const outcome = (res) => [res.status, res.code];
    const setStatus = (order, actor, body) =>
      api('POST', `/api/orders/${order.id}/status`, {
        token: actor.token,
        body: typeof body === 'string' ? { status: body } : body,
      });
    const readOrder = (order, actor) => api('GET', `/api/orders/${order.id}`, { token: actor.token });
    const historyOf = async (order) => (await getOrder(order.id)).statusHistory.map((h) => h.toStatus);

    async function addStaff(staffRole, isActive = true) {
      const actor = await createActor('RESTAURANT_OWNER');
      await prisma.restaurantStaff.create({
        data: { restaurantId: restaurant.id, userId: actor.userId, staffRole, isActive },
      });
      return actor;
    }

    /** Fails every write to one table inside transactions, until the returned function is called. */
    function failWritesTo(model, method) {
      const original = prisma.$transaction;
      prisma.$transaction = (work, ...rest) =>
        original.call(
          prisma,
          (tx) =>
            work(
              new Proxy(tx, {
                get(target, prop) {
                  if (prop === model) {
                    return { [method]: async () => { throw new Error('Simulated write failure'); } };
                  }
                  const value = target[prop];
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              }),
            ),
          ...rest,
        );
      return () => {
        prisma.$transaction = original;
      };
    }

    const paidOnline = (overrides = {}) => ({
      payments: {
        create: {
          amount: '125.00',
          method: 'UPI',
          provider: 'mock_gateway',
          status: 'PENDING',
          providerOrderId: `mock_ord_${crypto.randomUUID()}`,
          ...overrides,
        },
      },
    });

    // -----------------------------------------------------------------------
    console.log('POST /api/orders/:id/status');

    await test('restaurant owner, operator, manager and admin can prepare and finish an order', async () => {
      const actors = [owner, await addStaff('ORDER_OPERATOR'), await addStaff('MANAGER'), admin];
      for (const actor of actors) {
        const order = await createOrder('CONFIRMED');
        const preparing = await setStatus(order, actor, 'PREPARING');
        assert.deepEqual(
          [preparing.status, preparing.data.alreadyApplied, preparing.data.order.status],
          [200, false, 'PREPARING'],
        );
        const ready = await setStatus(order, actor, 'READY_FOR_PICKUP');
        assert.deepEqual([ready.status, ready.data.order.status], [200, 'READY_FOR_PICKUP']);
        const saved = await getOrder(order.id);
        assert.ok(saved.preparingAt && saved.readyAt);
        assert.deepEqual(saved.statusHistory.map((h) => h.toStatus), ['PREPARING', 'READY_FOR_PICKUP']);
        assert.ok(saved.statusHistory.every((h) => h.actorUserId === actor.userId));
      }
    });

    await test('the assigned rider can pick up and deliver', async () => {
      const rider = await createRider();
      const order = await createAssignedOrder(rider);
      for (const status of ['PICKED_UP', 'DELIVERED']) {
        const res = await setStatus(order, rider, status);
        assert.deepEqual([res.status, res.data.order.status], [200, status]);
      }
      assert.equal(await assertCapacityConsistent(rider.id), 0);
    });

    await test('customers and anonymous callers cannot set any status', async () => {
      const order = await createOrder('CONFIRMED');
      for (const body of ['PREPARING', 'READY_FOR_PICKUP', 'PICKED_UP', 'DELIVERED', { status: 'CANCELLED', reason: 'x' }]) {
        assert.deepEqual(outcome(await setStatus(order, customer, body)), [403, 'FORBIDDEN']);
        assert.equal((await setStatus(order, {}, body)).status, 401);
      }
      // A staff entry alone is not enough: the restaurant role has to be the active one.
      const staffCustomer = await createActor('CUSTOMER');
      await prisma.restaurantStaff.create({
        data: { restaurantId: restaurant.id, userId: staffCustomer.userId, staffRole: 'MANAGER' },
      });
      assert.deepEqual(outcome(await setStatus(order, staffCustomer, 'PREPARING')), [403, 'FORBIDDEN']);
      assert.deepEqual(await historyOf(order), []);
    });

    await test('other restaurants, menu editors, removed staff and other riders are refused', async () => {
      const order = await createOrder('CONFIRMED');
      const refused = [
        await createActor('RESTAURANT_OWNER'),
        await addStaff('MENU_EDITOR'),
        await addStaff('MANAGER', false),
      ];
      for (const actor of refused) {
        assert.deepEqual(outcome(await setStatus(order, actor, 'PREPARING')), [403, 'FORBIDDEN']);
        const cancel = await setStatus(order, actor, { status: 'CANCELLED', reason: 'x' });
        assert.deepEqual(outcome(cancel), [403, 'FORBIDDEN']);
      }
      assert.equal((await getOrder(order.id)).status, 'CONFIRMED');

      const assigned = await createAssignedOrder(await createRider());
      const other = await createRider();
      assert.deepEqual(outcome(await setStatus(assigned, other, 'PICKED_UP')), [404, 'DELIVERY_NOT_FOUND']);
      const unknown = { id: crypto.randomUUID() };
      assert.deepEqual(outcome(await setStatus(unknown, owner, 'PREPARING')), [404, 'ORDER_NOT_FOUND']);
    });

    await test('no role can take another role\'s steps', async () => {
      const rider = await createRider();
      const assigned = await createAssignedOrder(rider);
      const confirmed = await createOrder('CONFIRMED');
      for (const actor of [owner, admin]) {
        for (const status of ['PICKED_UP', 'DELIVERED']) {
          assert.deepEqual(outcome(await setStatus(assigned, actor, status)), [403, 'FORBIDDEN']);
        }
      }
      for (const body of ['PREPARING', 'READY_FOR_PICKUP', { status: 'CANCELLED', reason: 'x' }]) {
        assert.deepEqual(outcome(await setStatus(confirmed, rider, body)), [403, 'FORBIDDEN']);
        assert.deepEqual(outcome(await setStatus(assigned, rider, body)), [403, 'FORBIDDEN']);
      }
      assert.equal((await getOrder(confirmed.id)).status, 'CONFIRMED');
      assert.equal((await getOrder(assigned.id)).status, 'RIDER_ASSIGNED');
    });

    await test('invalid bodies are rejected', async () => {
      const order = await createOrder('CONFIRMED');
      const bodies = [
        {},
        { status: 'SHIPPED' },
        { status: 'CONFIRMED' },
        { status: 'SEARCHING_RIDER' },
        { status: 'RIDER_ASSIGNED' },
        { status: 'OUT_FOR_DELIVERY' },
        { status: 'CANCELLED' },
        { status: 'CANCELLED', reason: '   ' },
        { status: 'PREPARING', reason: 'not allowed here' },
        { status: 'PREPARING', role: 'ADMIN' },
      ];
      for (const body of bodies) {
        assert.deepEqual(outcome(await setStatus(order, owner, body)), [400, 'VALIDATION_ERROR']);
      }
      assert.deepEqual(await historyOf(order), []);
    });

    await test('skipped and backward transitions are refused', async () => {
      const cases = [
        ['CONFIRMED', 'READY_FOR_PICKUP'],
        ['READY_FOR_PICKUP', 'PREPARING'],
        ['SEARCHING_RIDER', 'READY_FOR_PICKUP'],
        ['DELIVERED', 'PREPARING'],
        ['CANCELLED', 'PREPARING'],
      ];
      for (const [from, to] of cases) {
        const order = await createOrder(from);
        assert.deepEqual(outcome(await setStatus(order, owner, to)), [409, 'INVALID_ORDER_TRANSITION']);
        assert.equal((await getOrder(order.id)).status, from);
      }
      const rider = await createRider();
      const assigned = await createAssignedOrder(rider);
      assert.deepEqual(outcome(await setStatus(assigned, rider, 'DELIVERED')), [409, 'INVALID_ORDER_TRANSITION']);
    });

    await test('an unpaid order cannot be prepared or finished', async () => {
      const order = await createOrder('PENDING_PAYMENT', paidOnline());
      for (const actor of [owner, admin]) {
        for (const status of ['PREPARING', 'READY_FOR_PICKUP']) {
          assert.deepEqual(outcome(await setStatus(order, actor, status)), [409, 'INVALID_ORDER_TRANSITION']);
        }
      }
      const cancel = await setStatus(order, owner, { status: 'CANCELLED', reason: 'x' });
      assert.deepEqual(outcome(cancel), [409, 'CANCELLATION_NOT_ALLOWED']);
      assert.equal((await getOrder(order.id)).status, 'PENDING_PAYMENT');
    });

    await test('a suspended restaurant cannot progress its orders', async () => {
      const order = await createOrder('CONFIRMED');
      const setVerification = (verificationStatus) =>
        prisma.restaurant.update({ where: { id: restaurant.id }, data: { verificationStatus } });
      await setVerification('SUSPENDED');
      try {
        assert.deepEqual(outcome(await setStatus(order, owner, 'PREPARING')), [403, 'RESTAURANT_SUSPENDED']);
      } finally {
        await setVerification('APPROVED');
      }
      assert.equal((await setStatus(order, owner, 'PREPARING')).status, 200);
    });

    await test('repeating a step changes nothing', async () => {
      const order = await createOrder('CONFIRMED');
      for (const status of ['PREPARING', 'READY_FOR_PICKUP']) {
        assert.equal((await setStatus(order, owner, status)).data.alreadyApplied, false);
        const before = await getOrder(order.id);
        const repeat = await setStatus(order, owner, status);
        assert.deepEqual([repeat.status, repeat.data.alreadyApplied], [200, true]);
        assert.equal((await getOrder(order.id)).version, before.version);
      }
      assert.deepEqual(await historyOf(order), ['PREPARING', 'READY_FOR_PICKUP']);
    });

    await test('rejecting a paid order refunds it once, however often it is repeated', async () => {
      const paid = paidOnline({ status: 'CAPTURED', providerPaymentId: `mock_pay_${crypto.randomUUID()}` });
      const order = await createOrder('CONFIRMED', paid);
      const reject = () => setStatus(order, owner, { status: 'CANCELLED', reason: 'Kitchen closed' });
      const first = await reject();
      assert.deepEqual([first.status, first.data.order.status], [200, 'CANCELLED']);
      assert.deepEqual([first.data.refundRequest.type, first.data.refundRequest.amount], ['REFUND', '125.00']);
      const repeat = await reject();
      assert.deepEqual([repeat.status, repeat.data.alreadyApplied], [200, true]);
      assert.equal(await prisma.refundRequest.count({ where: { orderId: order.id } }), 1);
      assert.deepEqual(await historyOf(order), ['CANCELLED']);
    });

    await test('an order the customer cancelled is not reported as the restaurant\'s cancellation', async () => {
      const order = await createOrder('CONFIRMED');
      const path = `/api/orders/${order.id}/cancel`;
      assert.equal((await api('POST', path, { token: customer.token, body: { reason: 'Changed my mind' } })).status, 200);
      const res = await setStatus(order, owner, { status: 'CANCELLED', reason: 'Kitchen closed' });
      assert.deepEqual(outcome(res), [409, 'ORDER_ALREADY_TERMINAL']);
    });

    await test('concurrent updates apply exactly once', async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const order = await createOrder('CONFIRMED');
        const same = await Promise.all([1, 2, 3].map(() => setStatus(order, owner, 'PREPARING')));
        assert.deepEqual(same.map((r) => r.status), [200, 200, 200]);
        assert.equal(same.filter((r) => !r.data.alreadyApplied).length, 1);
        assert.deepEqual(await historyOf(order), ['PREPARING']);

        const contested = await createOrder('PREPARING');
        const [ready, cancelled] = await Promise.all([
          setStatus(contested, owner, 'READY_FOR_PICKUP'),
          setStatus(contested, admin, { status: 'CANCELLED', reason: 'Race' }),
        ]);
        // Cancelling a ready order is legal, so cancelling always works and ready only if first.
        assert.equal(cancelled.status, 200);
        assert.ok([200, 409].includes(ready.status), `ready was ${ready.status}`);
        assert.deepEqual(
          await historyOf(contested),
          ready.status === 200 ? ['READY_FOR_PICKUP', 'CANCELLED'] : ['CANCELLED'],
        );
      }
    });

    // -----------------------------------------------------------------------
    console.log('GET /api/riders/:id/offers');

    const listOffers = (rider, query = '', token = rider.token) =>
      api('GET', `/api/riders/${rider.id}/offers${query}`, { token });

    /** One offer in every state. The overdue one is still PENDING in the database. */
    async function createOfferHistory(rider) {
      const offers = {};
      for (const name of ['open', 'overdue', 'expired', 'rejected', 'withdrawn', 'accepted']) {
        const order = await createOrder('SEARCHING_RIDER');
        offers[name] = await createOffer(order.id, rider.id);
      }
      await makeOverdue(offers.overdue.id);
      await makeOverdue(offers.expired.id);
      await prisma.deliveryOffer.update({
        where: { id: offers.expired.id },
        data: { status: 'EXPIRED', activeOrderKey: null, respondedAt: new Date() },
      });
      await rejectOffer({ riderId: rider.id, offerId: offers.rejected.id, reason: 'Too far' });
      await prisma.deliveryOffer.update({
        where: { id: offers.withdrawn.id },
        data: { status: 'CANCELLED', activeOrderKey: null, respondedAt: new Date() },
      });
      const accept = `/api/riders/${rider.id}/offers/${offers.accepted.id}/accept`;
      assert.equal((await api('POST', accept, { token: rider.token })).status, 200);
      return offers;
    }

    await test('by default a rider sees only their own open offers', async () => {
      const rider = await createRider();
      const other = await createRider();
      const offers = await createOfferHistory(rider);
      const theirs = await createOffer((await createOrder('SEARCHING_RIDER')).id, other.id);
      const res = await listOffers(rider);
      assert.equal(res.status, 200);
      assert.deepEqual(res.data.offers.map((o) => [o.id, o.status, o.isActionable]), [[offers.open.id, 'PENDING', true]]);
      assert.deepEqual(res.data.pagination, { page: 1, limit: 20, total: 1, totalPages: 1 });
      const all = await listOffers(rider, '?status=ALL');
      assert.ok(all.data.offers.every((o) => o.id !== theirs.id));
      assert.equal(JSON.stringify(all.data).includes('10 MG Road'), false, 'no delivery address');
    });

    await test('every state is reported correctly, and only open offers are actionable', async () => {
      const rider = await createRider();
      const offers = await createOfferHistory(rider);
      const expected = {
        open: 'PENDING',
        overdue: 'EXPIRED',
        expired: 'EXPIRED',
        rejected: 'REJECTED',
        withdrawn: 'CANCELLED',
        accepted: 'ACCEPTED',
      };
      const all = (await listOffers(rider, '?status=ALL')).data;
      assert.equal(all.pagination.total, 6);
      for (const [name, status] of Object.entries(expected)) {
        const listed = all.offers.find((o) => o.id === offers[name].id);
        assert.deepEqual([listed.status, listed.isActionable], [status, name === 'open'], name);
      }
      for (const status of ['PENDING', 'EXPIRED', 'REJECTED', 'CANCELLED', 'ACCEPTED']) {
        const { data } = await listOffers(rider, `?status=${status}`);
        const ids = Object.keys(expected).filter((n) => expected[n] === status).map((n) => offers[n].id);
        assert.deepEqual(data.offers.map((o) => o.id).sort(), ids.sort(), status);
      }
    });

    await test('results are paginated and bounded', async () => {
      const rider = await createRider();
      await createOfferHistory(rider);
      const seen = [];
      for (const page of [1, 2, 3]) {
        const { data } = await listOffers(rider, `?status=ALL&limit=2&page=${page}`);
        assert.deepEqual(data.pagination, { page, limit: 2, total: 6, totalPages: 3 });
        seen.push(...data.offers.map((o) => o.id));
      }
      assert.equal(new Set(seen).size, 6);
      for (const query of ['?limit=51', '?limit=0', '?page=0', '?status=OPEN']) {
        assert.deepEqual(outcome(await listOffers(rider, query)), [400, 'VALIDATION_ERROR']);
      }
    });

    await test('nobody else can read a rider\'s offers', async () => {
      const rider = await createRider();
      const other = await createRider();
      assert.equal((await listOffers(rider, '', null)).status, 401);
      for (const actor of [other, customer, owner, admin]) {
        assert.deepEqual(outcome(await listOffers(rider, '?status=ALL', actor.token)), [403, 'FORBIDDEN']);
      }
    });

    await test('offers withdrawn because the rider went offline are shown as such', async () => {
      const rider = await createRider();
      const offer = await createOffer((await createOrder('SEARCHING_RIDER')).id, rider.id);
      await updateRiderAndWithdrawOffers({ riderId: rider.id, decide: () => ({ availability: 'OFFLINE' }) });
      assert.deepEqual((await listOffers(rider)).data.offers, []);
      const { data } = await listOffers(rider, '?status=CANCELLED');
      assert.deepEqual(data.offers.map((o) => [o.id, o.isActionable]), [[offer.id, false]]);
    });

    // -----------------------------------------------------------------------
    console.log('GET /api/orders/:id');

    await test('customer, restaurant and admin access is unchanged', async () => {
      const order = await createOrder('CONFIRMED');
      for (const actor of [customer, owner, admin, await addStaff('MANAGER'), await addStaff('ORDER_OPERATOR')]) {
        const res = await readOrder(order, actor);
        assert.deepEqual([res.status, res.data?.order.id], [200, order.id]);
        assert.equal(res.data.order.customerId, customer.userId);
      }
      const refused = [
        await createActor('CUSTOMER'),
        await createActor('RESTAURANT_OWNER'),
        await addStaff('MENU_EDITOR'),
        await addStaff('MANAGER', false),
      ];
      for (const actor of refused) {
        assert.deepEqual(outcome(await readOrder(order, actor)), [403, 'FORBIDDEN']);
      }
      assert.equal((await readOrder(order, {})).status, 401);
    });

    await test('the assigned rider can read the order while delivering it', async () => {
      const rider = await createRider();
      const order = await createAssignedOrder(rider, {
        items: { create: { itemName: 'Paneer Tikka', quantity: 2, unitPrice: '50.00', lineTotal: '100.00' } },
      });
      for (const status of ['RIDER_ASSIGNED', 'PICKED_UP']) {
        if (status === 'PICKED_UP') await setStatus(order, rider, status);
        const res = await readOrder(order, rider);
        assert.deepEqual([res.status, res.data.order.status], [200, status]);
        assert.equal(res.data.assignment.riderProfileId, rider.id);
        assert.deepEqual(res.data.order.items.map((i) => [i.itemName, i.quantity]), [['Paneer Tikka', 2]]);
        assert.deepEqual(res.data.order.payment, { method: 'CASH_ON_DELIVERY', status: 'PENDING' });
        assert.equal(res.data.order.dropoff.address, '10 MG Road, Bengaluru');
        for (const hidden of ['customerId', 'payments', 'refundRequests', 'statusHistory']) {
          assert.equal(hidden in res.data.order, false, hidden);
        }
      }
    });

    await test('only the assigned rider gets the delivery phone number, and only during the delivery', async () => {
      const PHONE = '+919812345678';
      const address = await prisma.customerAddress.create({
        data: {
          userId: customer.userId,
          label: 'Home',
          phone: PHONE,
          addressLine1: '10 MG Road',
          city: 'Bengaluru',
          state: 'Karnataka',
          postalCode: '560001',
          latitude: 12.975,
          longitude: 77.605,
        },
      });
      const rider = await createRider({ maxCapacity: 4 });
      const other = await createRider();
      const hasPhone = (res) => JSON.stringify(res).includes(PHONE);
      const track = (order, actor) => api('GET', `/api/orders/${order.id}/track`, { token: actor.token });

      // An open offer doesn't show it. Accepting does.
      const order = await createOrder('SEARCHING_RIDER', { deliveryAddressId: address.id });
      const offer = await createOffer(order.id, rider.id);
      const offers = await api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
      assert.equal(offers.data.offers[0].id, offer.id);
      assert.equal(hasPhone(offers), false);
      const offerPath = `/api/riders/${rider.id}/offers/${offer.id}/accept`;
      const accepted = await api('POST', offerPath, { token: rider.token, body: {} });
      assert.equal(accepted.data.order.dropoff.phone, PHONE);

      // Nobody else gets it from the order, and tracking shows it to nobody.
      assert.equal((await readOrder(order, rider)).data.order.dropoff.phone, PHONE);
      assert.deepEqual(outcome(await readOrder(order, other)), [403, 'FORBIDDEN']);
      assert.equal(hasPhone(await readOrder(order, owner)), false);
      assert.equal(hasPhone(await track(order, rider)), false);

      const pickedUp = await setStatus(order, rider, 'PICKED_UP');
      assert.equal(pickedUp.data.order.dropoff.phone, PHONE);
      const delivered = await setStatus(order, rider, 'DELIVERED');
      const repeated = await setStatus(order, rider, 'DELIVERED');
      for (const res of [delivered, repeated]) {
        assert.deepEqual([res.status, res.data.order.dropoff.phone], [200, null]);
        assert.equal(hasPhone(res), false);
      }
      assert.deepEqual(outcome(await readOrder(order, rider)), [403, 'FORBIDDEN']);

      // After a transfer only the new rider has it.
      const transferred = await createAssignedOrder(rider, { deliveryAddressId: address.id });
      await prisma.deliveryAssignment.updateMany({
        where: { orderId: transferred.id },
        data: { status: 'REASSIGNED', activeOrderKey: null },
      });
      await prisma.deliveryAssignment.create({
        data: { orderId: transferred.id, riderProfileId: other.id, activeOrderKey: transferred.id },
      });
      assert.deepEqual(outcome(await readOrder(transferred, rider)), [403, 'FORBIDDEN']);
      assert.equal((await readOrder(transferred, other)).data.order.dropoff.phone, PHONE);

      // Without a number on the address there is none. The account's own number is not used.
      await prisma.customerAddress.update({ where: { id: address.id }, data: { phone: null } });
      const account = await prisma.user.findUnique({ where: { id: customer.userId } });
      const withoutPhone = await readOrder(transferred, other);
      assert.equal(withoutPhone.data.order.dropoff.phone, null);
      assert.equal(JSON.stringify(withoutPhone).includes(account.phone), false);
    });

    await test('unassigned riders cannot read it, not even with an open offer', async () => {
      const rider = await createRider();
      const other = await createRider();
      const assigned = await createAssignedOrder(rider);
      const offered = await createOrder('SEARCHING_RIDER');
      await createOffer(offered.id, other.id);
      for (const order of [assigned, offered, { id: crypto.randomUUID() }]) {
        assert.deepEqual(outcome(await readOrder(order, other)), [403, 'FORBIDDEN']);
      }
    });

    await test('access ends when the delivery is finished, cancelled or handed to another rider', async () => {
      const rider = await createRider({ maxCapacity: 3 });
      const delivered = await createAssignedOrder(rider);
      await setStatus(delivered, rider, 'PICKED_UP');
      await setStatus(delivered, rider, 'DELIVERED');
      const cancelled = await createAssignedOrder(rider);
      const cancelPath = `/api/orders/${cancelled.id}/cancel`;
      assert.equal((await api('POST', cancelPath, { token: admin.token, body: { reason: 'Test' } })).status, 200);

      // Nothing reassigns orders yet, so the transfer is written the way the schema describes it.
      const transferred = await createAssignedOrder(rider);
      assert.equal((await readOrder(transferred, rider)).status, 200);
      const next = await createRider();
      await prisma.deliveryAssignment.updateMany({
        where: { orderId: transferred.id },
        data: { status: 'REASSIGNED', activeOrderKey: null },
      });
      await prisma.deliveryAssignment.create({
        data: { orderId: transferred.id, riderProfileId: next.id, activeOrderKey: transferred.id },
      });

      for (const order of [delivered, cancelled, transferred]) {
        assert.deepEqual(outcome(await readOrder(order, rider)), [403, 'FORBIDDEN']);
      }
      assert.equal((await readOrder(transferred, next)).status, 200);
    });

    // -----------------------------------------------------------------------
    console.log('POST /api/payments/webhook');

    const hmac = (text, secret = env.paymentWebhookSecret) =>
      crypto.createHmac('sha256', secret).update(text).digest('hex');
    const nowSec = () => Math.floor(Date.now() / 1000);
    const sign = (body, { secret, at = nowSec() } = {}) =>
      `t=${at},v1=${hmac(`${at}.${body}`, secret)}`;

    async function sendRaw(body, headers = { 'X-Signature': sign(body) }) {
      const res = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
      });
      const json = await res.json();
      return { status: res.status, code: json.code, replayed: json.replayed, data: json.data };
    }
    const send = (event) => sendRaw(JSON.stringify(event));

    async function createUnpaidOrder(paymentOverrides = {}) {
      const order = await createOrder('PENDING_PAYMENT', paidOnline(paymentOverrides));
      const payment = await prisma.payment.findFirst({ where: { orderId: order.id } });
      const event = {
        eventId: `evt_${crypto.randomUUID()}`,
        eventType: 'payment.captured',
        providerOrderId: payment.providerOrderId,
        providerPaymentId: `mock_pay_${order.id}`,
        amountPaise: 12500,
        currency: 'INR',
      };
      return { order, event };
    }
    async function assertPaid({ order }, isPaid) {
      const saved = await getOrder(order.id);
      const payment = await prisma.payment.findFirst({ where: { orderId: order.id } });
      assert.deepEqual(
        [saved.status, payment.status, saved.statusHistory.length],
        isPaid ? ['CONFIRMED', 'CAPTURED', 1] : ['PENDING_PAYMENT', 'PENDING', 0],
      );
    }

    await test('a validly signed event confirms the order', async () => {
      const target = await createUnpaidOrder();
      const res = await send(target.event);
      assert.deepEqual([res.status, res.replayed], [200, false]);
      await assertPaid(target, true);
    });

    await test('missing, wrong and malformed signatures are refused', async () => {
      const target = await createUnpaidOrder();
      const body = JSON.stringify(target.event);
      const at = nowSec();
      const valid = sign(body, { at });
      const signature = valid.split('v1=')[1];
      const headers = [
        {},
        { 'X-Signature': '' },
        // No timestamp, or none that is a Unix time in seconds.
        { 'X-Signature': signature },
        { 'X-Signature': `v1=${signature}` },
        { 'X-Signature': `t=,v1=${signature}` },
        { 'X-Signature': `t=soon,v1=${signature}` },
        { 'X-Signature': `t=-${at},v1=${signature}` },
        { 'X-Signature': sign(body, { at: Date.now() }) },
        // A malformed or wrong signature.
        { 'X-Signature': `t=${at}` },
        { 'X-Signature': `t=${at},v1=` },
        { 'X-Signature': `t=${at},v1=${'0'.repeat(64)}` },
        { 'X-Signature': valid.slice(0, -1) },
        { 'X-Signature': `${valid}00` },
        { 'X-Signature': `${valid.slice(0, -1)}\u00e9` },
        { 'X-Signature': sign(body, { secret: 'another-secret' }) },
        // Signed without the timestamp, or with another one.
        { 'X-Signature': `t=${at},v1=${hmac(body)}` },
        { 'X-Signature': `t=${at + 1},v1=${signature}` },
        // The older headers have no timestamp, so this path ignores them.
        { 'X-Mock-Signature': hmac(body) },
        { 'X-Webhook-Signature': hmac(body) },
      ];
      for (const header of headers) {
        assert.deepEqual(outcome(await sendRaw(body, header)), [401, 'INVALID_WEBHOOK_SIGNATURE']);
      }
      await assertPaid(target, false);
      assert.equal(await prisma.idempotencyRecord.count(), 0);
    });

    await test('the signature matches one computed independently with openssl', async () => {
      // printf '%s' '1700000000.{"a":1}' | openssl dgst -sha256 -hmac test-secret
      const expected = '8cb2c3355fca388e9ac2caec004f4d5d7045d74937ab5faad61dc11682247a9f';
      const verify = () =>
        new MockPaymentGateway().verifyAndParseWebhook({
          rawBody: Buffer.from('{"a":1}'),
          headers: { 'x-signature': `t=1700000000,v1=${expected}` },
          secret: 'test-secret',
          requireTimestamp: true,
        });
      const realNow = Date.now;
      Date.now = () => 1_700_000_000_000;
      try {
        // Past the signature check, the incomplete event itself is what gets refused.
        assert.throws(verify, { code: 'INVALID_WEBHOOK_PAYLOAD' });
      } finally {
        Date.now = realNow;
      }
      assert.throws(verify, { code: 'WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE' });
    });

    await test('expired and far future timestamps are refused, within the configured tolerance', async () => {
      const target = await createUnpaidOrder();
      const body = JSON.stringify(target.event);
      const sendAt = (offset) => sendRaw(body, { 'X-Signature': sign(body, { at: nowSec() + offset }) });
      for (const [tolerance, offsets] of [[300, [-310, 310, -86_400, 86_400]], [30, [-60, 60]]]) {
        env.paymentWebhookToleranceSec = tolerance;
        for (const offset of offsets) {
          assert.deepEqual(outcome(await sendAt(offset)), [401, 'WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE']);
        }
      }
      await assertPaid(target, false);
      assert.equal(await prisma.idempotencyRecord.count(), 0);

      env.paymentWebhookToleranceSec = 300;
      assert.equal((await sendAt(-280)).status, 200);
      await assertPaid(target, true);
      const early = await createUnpaidOrder();
      const earlyBody = JSON.stringify(early.event);
      const header = sign(earlyBody, { at: nowSec() + 280 });
      assert.equal((await sendRaw(earlyBody, { 'X-Signature': header })).status, 200);
      await assertPaid(early, true);
    });

    await test('a captured request works once, and not at all once it is too old', async () => {
      const target = await createUnpaidOrder();
      const body = JSON.stringify(target.event);
      const headers = { 'X-Signature': sign(body, { at: nowSec() - 60 }) };
      assert.equal((await sendRaw(body, headers)).replayed, false);
      assert.equal((await sendRaw(body, headers)).replayed, true);
      env.paymentWebhookToleranceSec = 30;
      assert.deepEqual(outcome(await sendRaw(body, headers)), [401, 'WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE']);
      // The provider signs a retry again. The event ID still identifies it.
      assert.equal((await sendRaw(body)).replayed, true);
      await assertPaid(target, true);
    });

    await test('the signature covers the exact bytes of the body', async () => {
      const target = await createUnpaidOrder();
      const compact = JSON.stringify(target.event);
      const spaced = JSON.stringify(target.event, null, 2);
      const changed = compact.replace('12500', '12501');
      for (const body of [spaced, changed]) {
        const res = await sendRaw(body, { 'X-Signature': sign(compact) });
        assert.deepEqual(outcome(res), [401, 'INVALID_WEBHOOK_SIGNATURE']);
      }
      await assertPaid(target, false);
      assert.equal((await sendRaw(spaced)).status, 200, 'valid when those bytes were signed');
      await assertPaid(target, true);
    });

    await test('without a configured secret every event is refused', async () => {
      const target = await createUnpaidOrder();
      const secret = env.paymentWebhookSecret;
      env.paymentWebhookSecret = '';
      try {
        const res = await sendRaw(JSON.stringify(target.event), { 'X-Signature': sign('x', { secret: 'x' }) });
        assert.deepEqual(outcome(res), [503, 'WEBHOOK_SECRET_NOT_CONFIGURED']);
      } finally {
        env.paymentWebhookSecret = secret;
      }
      await assertPaid(target, false);
    });

    await test('a replayed event is answered from the first result', async () => {
      const target = await createUnpaidOrder();
      const first = await send(target.event);
      const version = (await getOrder(target.order.id)).version;
      const replay = await send(target.event);
      assert.deepEqual([replay.status, replay.replayed], [200, true]);
      assert.equal(replay.data.order.status, first.data.order.status);
      assert.equal((await getOrder(target.order.id)).version, version);
      await assertPaid(target, true);
      const altered = await send({ ...target.event, amountPaise: 1 });
      assert.deepEqual(outcome(altered), [409, 'IDEMPOTENCY_KEY_MISMATCH']);
    });

    await test('concurrent deliveries of one event are processed once', async () => {
      for (let round = 0; round < RACE_ROUNDS; round += 1) {
        const target = await createUnpaidOrder();
        const results = await Promise.all([1, 2, 3].map(() => send(target.event)));
        assert.equal(results.filter((r) => r.status === 200 && r.replayed === false).length, 1);
        for (const res of results) {
          // 409 asks the provider to send it again later, which is then a replay.
          assert.ok(res.status === 200 || res.code === 'REQUEST_IN_PROGRESS', `${res.status} ${res.code}`);
        }
        await assertPaid(target, true);
      }
    });

    await test('a second event for a paid order changes nothing', async () => {
      const target = await createUnpaidOrder();
      await send(target.event);
      for (const eventType of ['payment.captured', 'payment.authorized', 'payment.failed']) {
        const res = await send({ ...target.event, eventId: `evt_${crypto.randomUUID()}`, eventType });
        assert.deepEqual([res.status, res.data.ignored], [200, true], eventType);
      }
      await assertPaid(target, true);
    });

    await test('unknown event types are acknowledged without effect', async () => {
      const target = await createUnpaidOrder();
      const res = await send({ ...target.event, eventType: 'payment.disputed' });
      assert.deepEqual([res.status, res.data.ignored], [200, true]);
      await assertPaid(target, false);
    });

    await test('a wrong amount or an unknown payment does not mark anything paid', async () => {
      const target = await createUnpaidOrder();
      const wrongAmount = await send({ ...target.event, amountPaise: 100 });
      assert.deepEqual(outcome(wrongAmount), [400, 'PAYMENT_AMOUNT_MISMATCH']);
      const unknown = await send({
        ...target.event,
        eventId: `evt_${crypto.randomUUID()}`,
        providerOrderId: 'mock_ord_unknown',
        providerPaymentId: 'mock_pay_unknown',
      });
      assert.deepEqual(outcome(unknown), [404, 'PAYMENT_NOT_FOUND']);
      await assertPaid(target, false);
    });

    await test('a failure halfway rolls everything back, and the next delivery succeeds', async () => {
      const target = await createUnpaidOrder();
      const restore = failWritesTo('orderStatusHistory', 'create');
      try {
        assert.equal((await send(target.event)).status, 500);
      } finally {
        restore();
      }
      await assertPaid(target, false);
      const retry = await send(target.event);
      assert.deepEqual([retry.status, retry.replayed], [200, false]);
      await assertPaid(target, true);
    });

    await test('net banking payments are confirmed too', async () => {
      const target = await createUnpaidOrder({ method: 'NET_BANKING' });
      assert.equal((await send(target.event)).status, 200);
      await assertPaid(target, true);
      const payment = await prisma.payment.findFirst({ where: { orderId: target.order.id } });
      assert.equal(payment.method, 'NET_BANKING');
    });

    await test('the older provider path accepts X-Signature and its own header', async () => {
      for (const [header, signer] of [['X-Signature', sign], ['X-Mock-Signature', hmac]]) {
        const target = await createUnpaidOrder();
        const body = JSON.stringify(target.event);
        const res = await fetch(`${baseUrl}/api/payments/webhooks/mock_gateway`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [header]: signer(body) },
          body,
        });
        assert.equal(res.status, 200, header);
        await res.arrayBuffer();
        await assertPaid(target, true);
      }
    });

    // -----------------------------------------------------------------------
    console.log('POST /api/eval/actors');

    // The exact request the evaluator sends.
    const EVAL_REQUEST = {
      riders: 3,
      restaurants: 2,
      customers: 5,
      near: { lat: 26.7606, lng: 83.3732 },
      rider_capacity: 2,
    };

    async function requestActors(body = EVAL_REQUEST, secret = EVAL_SECRET) {
      const res = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(secret !== undefined ? { 'X-Eval-Secret': secret } : {}),
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      const json = JSON.parse(text);
      return { status: res.status, code: json.code, data: json.data, text, headers: res.headers };
    }
    const evalUsers = () => prisma.user.findMany({ where: { email: { endsWith: '@invalid' } } });
    const allActors = ({ admin: evalAdmin, riders, restaurants, customers }) => [
      evalAdmin,
      ...riders,
      ...restaurants,
      ...customers,
    ];
    const idsOf = (data) => allActors(data).map((actor) => actor.id);
    const metersFrom = (near, { lat, lng }) => computeDistanceMeters(near.lat, near.lng, lat, lng);

    /** Only from MySQL, so what stays in MongoDB must not get in the way of the next request. */
    async function deleteEvalActors() {
      await prisma.deliveryAssignment.deleteMany({});
      await prisma.deliveryOffer.deleteMany({});
      await prisma.payment.deleteMany({});
      await prisma.order.deleteMany({});
      await prisma.restaurant.deleteMany({ where: { slug: { startsWith: 'eval--' } } });
      await prisma.riderProfile.deleteMany({ where: { user: { email: { endsWith: '@invalid' } } } });
      await prisma.user.deleteMany({ where: { email: { endsWith: '@invalid' } } });
    }

    /** The harness removes rider profiles between tests, so eval accounts can't outlive one. */
    const evalTest = (name, fn) =>
      test(name, async () => {
        env.evalModeEnabled = true;
        env.evalSecret = EVAL_SECRET;
        try {
          await fn();
        } finally {
          await deleteEvalActors();
        }
      });

    await evalTest('without MongoDB nothing is created, because restaurants need menus', async () => {
      assert.deepEqual(outcome(await requestActors()), [503, 'MONGODB_UNAVAILABLE']);
      assert.deepEqual(await evalUsers(), []);
      assert.equal((await requestActors({ ...EVAL_REQUEST, restaurants: 0 })).status, 200);
    });

    const dropScratchMongo = await connectScratchMongo();
    try {
      await Promise.all([RestaurantCatalog.init(), MenuCategory.init(), MenuItem.init()]);

      await evalTest('when disabled, the endpoint looks like it does not exist', async () => {
        env.evalModeEnabled = false;
        assert.deepEqual(outcome(await requestActors()), [404, 'ROUTE_NOT_FOUND']);
        assert.deepEqual(await evalUsers(), []);
      });

      await evalTest('a wrong secret is refused, and without one there is no admin', async () => {
        for (const secret of ['', 'wrong', EVAL_SECRET.slice(0, -1), `${EVAL_SECRET}0`]) {
          assert.deepEqual(outcome(await requestActors(EVAL_REQUEST, secret)), [401, 'INVALID_EVAL_SECRET']);
        }
        assert.deepEqual(await evalUsers(), []);

        // The evaluator sends no secret. Not even an admin session gets the evaluation admin then.
        for (const configuredSecret of [EVAL_SECRET, '']) {
          env.evalSecret = configuredSecret;
          const res = await api('POST', '/api/eval/actors', { token: admin.token, body: EVAL_REQUEST });
          assert.deepEqual([res.status, res.data.riders.length], [200, 3]);
          assert.equal('admin' in res.data, false);
          const evalAdmins = { role: 'ADMIN', user: { email: { endsWith: '@invalid' } } };
          assert.equal(await prisma.userRole.count({ where: evalAdmins }), 0);
        }
        // Without a configured secret, no value is the right one.
        assert.deepEqual(outcome(await requestActors()), [401, 'INVALID_EVAL_SECRET']);
      });

      await evalTest('production and unsafe secrets keep it off and stop the server from starting', async () => {
        const safe = { nodeEnv: 'test', evalModeEnabled: true, evalSecret: EVAL_SECRET };
        validateEvalConfig(safe);
        validateEvalConfig({ nodeEnv: 'production', evalModeEnabled: false, evalSecret: '' });
        validateEvalConfig({ ...safe, nodeEnv: 'staging', evalSecret: '' });
        const unsafe = [{ ...safe, nodeEnv: 'production' }, { ...safe, evalSecret: 'short' }];
        const originalNodeEnv = env.nodeEnv;
        for (const config of unsafe) {
          assert.throws(() => validateEvalConfig(config), /EVAL_/);
          Object.assign(env, config);
          try {
            const res = await requestActors(EVAL_REQUEST, config.evalSecret);
            assert.deepEqual(outcome(res), [404, 'ROUTE_NOT_FOUND']);
          } finally {
            env.nodeEnv = originalNodeEnv;
          }
        }
        assert.deepEqual(await evalUsers(), [], 'no admin or other account in production');
        const lifecycle = createServerLifecycle({
          logEnv: () => {},
          validatePayment: () => {},
          validateRouting: () => {},
          validateDispatch: () => {},
          validateSupport: () => {},
          config: { ...env, ...unsafe[0] },
          connectMysql: async () => assert.fail('must stop before connecting'),
        });
        await assert.rejects(lifecycle.startServer(), /EVAL_MODE_ENABLED/);
      });

      await evalTest('the exact evaluator request returns the requested actors with working tokens', async () => {
        const res = await requestActors();
        assert.equal(res.status, 200, res.text);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const { data } = res;
        assert.deepEqual(Object.keys(data), ['admin', 'riders', 'restaurants', 'customers']);
        assert.deepEqual([data.riders.length, data.restaurants.length, data.customers.length], [3, 2, 5]);
        assert.equal(new Set(idsOf(data)).size, 11);

        const groups = [
          ['ADMIN', [data.admin], 'id'],
          ['RIDER', data.riders, 'userId'],
          ['RESTAURANT_OWNER', data.restaurants, 'ownerId'],
          ['CUSTOMER', data.customers, 'id'],
        ];
        for (const [role, actors, userIdKey] of groups) {
          for (const actor of actors) {
            const me = await api('GET', '/api/auth/me', { token: actor.token });
            assert.equal(me.status, 200);
            assert.deepEqual([me.data.user.id, me.data.user.roles], [actor[userIdKey], [role]]);
            assert.equal(actor.role, role);
          }
        }
        const refreshed = await api('POST', '/api/auth/refresh', {
          body: { refreshToken: data.customers[0].refreshToken },
        });
        assert.equal(refreshed.status, 200);

        for (const { id } of data.riders) {
          const profile = await prisma.riderProfile.findUnique({ where: { id } });
          assert.deepEqual(
            [profile.isVerified, profile.availability, profile.maxCapacity],
            [true, 'AVAILABLE', 2],
          );
        }
        for (const { id, menu } of data.restaurants) {
          assert.equal(menu.length, 3);
          const shown = await fetch(`${baseUrl}/api/discover/restaurants/${id}/menu`);
          assert.equal(shown.status, 200, 'customers can see the menu');
          const listing = await shown.text();
          assert.ok(menu.every((item) => listing.includes(item.id)));
        }
      });

      await evalTest('other counts, capacities and places are honoured', async () => {
        const places = [EVAL_REQUEST.near, { lat: -33.8688, lng: 151.2093 }, { lat: 0, lng: 0 }];
        for (const near of places) {
          const { status, data, text } = await requestActors({
            riders: 1,
            restaurants: 1,
            customers: 2,
            near,
            rider_capacity: 4,
          });
          assert.equal(status, 200, text);
          assert.deepEqual([data.riders.length, data.restaurants.length, data.customers.length], [1, 1, 2]);
          assert.equal(data.riders[0].capacity, 4);
          for (const actor of [...data.riders, ...data.restaurants, ...data.customers]) {
            assert.ok(metersFrom(near, actor.location) <= 2010, JSON.stringify(actor.location));
          }
          const online = await findNearbyRiders({ latitude: near.lat, longitude: near.lng, radiusMeters: 1100 });
          assert.deepEqual(online.map((r) => r.riderId), [data.riders[0].id]);
        }
        const none = await requestActors({ ...EVAL_REQUEST, riders: 0, restaurants: 0, customers: 0 });
        assert.deepEqual([none.status, idsOf(none.data)], [200, [none.data.admin.id]]);
      });

      await evalTest('invalid requests are refused, and unknown fields are ignored', async () => {
        const invalid = [
          {},
          { ...EVAL_REQUEST, riders: undefined },
          { ...EVAL_REQUEST, riders: -1 },
          { ...EVAL_REQUEST, restaurants: 1.5 },
          { ...EVAL_REQUEST, customers: '5' },
          { ...EVAL_REQUEST, customers: 1_000_000 },
          { ...EVAL_REQUEST, near: undefined },
          { ...EVAL_REQUEST, near: { lat: 26.7606 } },
          { ...EVAL_REQUEST, near: { lat: 91, lng: 0 } },
          { ...EVAL_REQUEST, near: { lat: 0, lng: 181 } },
          { ...EVAL_REQUEST, rider_capacity: 0 },
        ];
        for (const body of invalid) {
          assert.deepEqual(outcome(await requestActors(body)), [400, 'VALIDATION_ERROR'], JSON.stringify(body));
        }
        assert.deepEqual(await evalUsers(), []);

        const extra = await requestActors({
          ...EVAL_REQUEST,
          admin: { email: 'dispatch@example.com' },
          userId: customer.userId,
        });
        assert.equal(extra.status, 200);
        assert.equal(extra.text.includes(customer.userId), false);
      });

      await evalTest('repeated and simultaneous requests return the same actors', async () => {
        const results = await Promise.all([1, 2, 3].map(() => requestActors()));
        results.push(await requestActors());
        for (const res of results) {
          assert.equal(res.status, 200, res.text);
          assert.deepEqual(idsOf(res.data), idsOf(results[0].data));
          assert.deepEqual(
            res.data.restaurants.map((r) => r.menu),
            results[0].data.restaurants.map((r) => r.menu),
          );
        }
        assert.equal((await evalUsers()).length, 11);
        const restaurantIds = results[0].data.restaurants.map((r) => r.id);
        assert.equal(await MenuItem.countDocuments({ restaurantId: { $in: restaurantIds } }), 6);
        const tokens = results.flatMap((r) => allActors(r.data).map((a) => a.token));
        assert.equal(new Set(tokens).size, tokens.length, 'every request gets its own sessions');

        const more = await requestActors({ ...EVAL_REQUEST, riders: 4, customers: 1, rider_capacity: 3 });
        const [first] = results;
        assert.deepEqual(more.data.riders.slice(0, 3).map((r) => r.id), first.data.riders.map((r) => r.id));
        assert.deepEqual(more.data.riders.map((r) => r.capacity), [3, 3, 3, 3]);
        assert.equal(more.data.customers[0].id, first.data.customers[0].id);

        const elsewhere = await requestActors({ ...EVAL_REQUEST, near: { lat: 12.9716, lng: 77.5946 } });
        assert.equal(elsewhere.data.admin.id, first.data.admin.id, 'there is only one admin');
        const known = new Set(first.data.restaurants.map((r) => r.id));
        assert.ok(elsewhere.data.restaurants.every((r) => !known.has(r.id)), 'restaurants never move');
      });

      await evalTest('it still works after only MySQL was reset', async () => {
        const before = await requestActors();
        assert.equal(before.status, 200, before.text);
        await deleteEvalActors();
        const [after, simultaneous] = await Promise.all([requestActors(), requestActors()]);
        assert.deepEqual([after.status, simultaneous.status], [200, 200], after.text + simultaneous.text);
        assert.deepEqual(idsOf(simultaneous.data), idsOf(after.data));
        const slugs = await prisma.restaurant.findMany({
          where: { slug: { startsWith: 'eval--' } },
          select: { id: true, slug: true, catalogSyncStatus: true },
        });
        assert.equal(slugs.length, 2);
        for (const { id, slug, catalogSyncStatus } of slugs) {
          const catalogs = await RestaurantCatalog.find({ slug }).lean();
          assert.deepEqual([catalogSyncStatus, catalogs.map((c) => c.restaurantId)], ['SYNCED', [id]]);
        }
        assert.ok(after.data.restaurants.every((r) => r.menu.length === 3));
      });

      await evalTest('the actors can take an order from the menu to the door', async () => {
        const { data } = await requestActors({ ...EVAL_REQUEST, riders: 1, restaurants: 1, customers: 1 });
        const [rider] = data.riders;
        const [kitchen] = data.restaurants;
        const [buyer] = data.customers;
        const res = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': crypto.randomUUID(),
            Authorization: `Bearer ${buyer.token}`,
          },
          body: JSON.stringify({
            restaurantId: kitchen.id,
            deliveryAddressId: buyer.deliveryAddressId,
            items: [{ menuItemId: kitchen.menu[0].id, quantity: 1 }],
            paymentMethod: 'CASH_ON_DELIVERY',
          }),
        });
        const placed = await res.json();
        assert.equal(res.status, 201, JSON.stringify(placed));
        const { order } = placed.data;
        for (const status of ['PREPARING', 'READY_FOR_PICKUP']) {
          assert.equal((await setStatus(order, kitchen, status)).status, 200);
        }
        assert.equal((await processDispatchBatch()).offered, 1);
        const offers = await api('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
        assert.equal(offers.data.offers[0].orderId, order.id);
        const accepted = await api('POST', `/api/riders/${rider.id}/offers/${offers.data.offers[0].id}/accept`, {
          token: rider.token,
          body: {},
        });
        assert.equal(accepted.status, 200);

        // Asking again during the delivery returns another, free rider and leaves this one alone.
        const before = await getRider(rider.id);
        const during = await requestActors({
          ...EVAL_REQUEST,
          riders: 1,
          restaurants: 1,
          customers: 1,
          rider_capacity: 1,
        });
        assert.notEqual(during.data.riders[0].id, rider.id);
        assert.equal(during.data.customers[0].id, buyer.id);
        assert.deepEqual(await getRider(rider.id), before);

        // The first token still finishes the delivery.
        for (const status of ['PICKED_UP', 'DELIVERED']) {
          assert.equal((await setStatus(order, rider, status)).status, 200);
        }
        const seenByAdmin = await readOrder(order, data.admin);
        assert.deepEqual([seenByAdmin.status, seenByAdmin.data.order.status], [200, 'DELIVERED']);
      });

      await evalTest('abandoned deliveries never leave a repeated request without free riders', async () => {
        const request = { ...EVAL_REQUEST, restaurants: 0, customers: 0 };
        const first = (await requestActors(request)).data.riders;

        // One rider is left full, one half full, and one offline with a changed capacity.
        const abandoned = [
          await createAssignedOrder(first[0]),
          await createAssignedOrder(first[0]),
          await createAssignedOrder(first[1]),
        ];
        await prisma.riderProfile.update({
          where: { id: first[2].id },
          data: { availability: 'OFFLINE', maxCapacity: 7 },
        });
        const busyBefore = await Promise.all([getRider(first[0].id), getRider(first[1].id)]);

        const [again, simultaneous] = await Promise.all([requestActors(request), requestActors(request)]);
        assert.deepEqual([again.status, simultaneous.status], [200, 200], again.text + simultaneous.text);
        assert.deepEqual(idsOf(simultaneous.data), idsOf(again.data));
        const { riders } = again.data;
        assert.equal(new Set(riders.map((r) => r.id)).size, 3);
        assert.equal(riders[0].id, first[2].id, 'the free rider is used again');
        const online = await findNearbyRiders({
          latitude: request.near.lat,
          longitude: request.near.lng,
          radiusMeters: 1100,
        });
        for (const { id } of riders) {
          const { availability, maxCapacity, activeOrderCount } = await getRider(id);
          assert.deepEqual([availability, maxCapacity, activeOrderCount], ['AVAILABLE', 2, 0]);
          assert.ok(online.some((r) => r.riderId === id), 'free riders are online');
        }

        // The deliveries and their riders are untouched.
        assert.deepEqual(await Promise.all([getRider(first[0].id), getRider(first[1].id)]), busyBefore);
        for (const { id } of abandoned) {
          const order = await getOrder(id);
          assert.deepEqual([order.status, order.assignments[0].activeOrderKey], ['RIDER_ASSIGNED', id]);
        }

        // Once a delivery is over, its rider is available for the next request again.
        for (const { id } of abandoned) {
          const path = `/api/orders/${id}/cancel`;
          assert.equal((await api('POST', path, { token: admin.token, body: { reason: 'Test' } })).status, 200);
        }
        assert.deepEqual((await requestActors(request)).data.riders.map((r) => r.id), first.map((r) => r.id));
      });

      await evalTest('the admin is the only one, and an admin decision about an actor is kept', async () => {
        const { data } = await requestActors();
        const admins = await prisma.userRole.count({ where: { role: 'ADMIN', user: { email: { endsWith: '@invalid' } } } });
        assert.equal(admins, 1);
        for (const actor of [...data.riders, ...data.restaurants, ...data.customers]) {
          const res = await api('POST', '/api/auth/switch-role', { token: actor.token, body: { role: 'ADMIN' } });
          assert.equal(res.status, 403);
        }
        const [suspended, unverified] = data.riders;
        await prisma.riderProfile.update({ where: { id: suspended.id }, data: { availability: 'SUSPENDED' } });
        await prisma.riderProfile.update({
          where: { id: unverified.id },
          data: { isVerified: false, availability: 'OFFLINE' },
        });
        const again = await requestActors();
        assert.equal(again.data.riders[0].availability, 'SUSPENDED');
        assert.deepEqual(
          [again.data.riders[1].isVerified, again.data.riders[1].availability],
          [false, 'OFFLINE'],
        );
        await prisma.user.update({ where: { id: data.customers[0].id }, data: { isActive: false } });
        assert.deepEqual(outcome(await requestActors()), [409, 'EVAL_ACTOR_DISABLED']);
      });

      await evalTest('it reveals nothing about real accounts, and nobody can take over an actor', async () => {
        const res = await requestActors();
        const real = await prisma.user.findMany({ where: { NOT: { email: { endsWith: '@invalid' } } } });
        assert.ok(real.length >= 3);
        for (const user of real) {
          assert.equal(res.text.includes(user.id) || res.text.includes(user.email), false);
        }
        const users = await evalUsers();
        assert.equal(users.length, 11);
        for (const user of users) {
          assert.equal(res.text.includes(user.passwordHash), false);
          assert.match(user.passwordHash, /^\$argon2id\$/);
          // Registration would refuse these, so an actor can't be registered in advance.
          const registration = { fullName: 'Someone', password: 'StrongPassword#1' };
          const validPhone = { ...registration, email: user.email, phone: '+15551234567' };
          const validEmail = { ...registration, email: 'someone@example.com', phone: user.phone };
          assert.equal(registerSchema.body.safeParse(validPhone).success, false);
          assert.equal(registerSchema.body.safeParse(validEmail).success, false);
        }
        assert.doesNotMatch(res.text, /passwordHash|argon2/i);
      });
    } finally {
      await dropScratchMongo();
    }
  },
);
