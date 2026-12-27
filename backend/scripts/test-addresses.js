/**
 * Customer addresses (GET and POST /api/addresses) and ordering with a saved one, over HTTP.
 * How to run them safely: see scripts/lib/isolatedStores.js. TEST_MONGODB_URI is needed too.
 */
import { runWithHarness } from './lib/riderTestHarness.js';
import { connectScratchMongo } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { env } from '../src/config/env.js';
import { MenuCategory, MenuItem, RestaurantCatalog } from '../src/models/index.js';
import { MAX_ADDRESSES_PER_CUSTOMER } from '../src/services/address.service.js';

const NEAR = { lat: 26.7606, lng: 83.3732 };
const HOME = {
  label: 'Home',
  recipientName: 'Asha Rao',
  phone: '+919876543210',
  addressLine1: '12 Lake Road',
  addressLine2: 'Flat 4',
  city: 'Gorakhpur',
  state: 'Uttar Pradesh',
  postalCode: '273001',
  latitude: 26.7651,
  longitude: 83.3789,
};

await runWithHarness('customer address', async ({ prisma, test, api, baseUrl, createActor, owner, admin }) => {
  const outcome = (res) => [res.status, res.code];
  const save = (actor, body) => api('POST', '/api/addresses', { token: actor.token, body });
  const list = async (actor) => {
    const res = await api('GET', '/api/addresses', { token: actor.token });
    assert.equal(res.status, 200);
    return res.data.addresses;
  };
  const savedCount = (actor) => prisma.customerAddress.count({ where: { userId: actor.userId } });

  await test('a saved address is returned, listed and stored for the signed-in customer', async () => {
    const actor = await createActor('CUSTOMER');
    assert.deepEqual(await list(actor), []);
    const res = await save(actor, HOME);
    assert.equal(res.status, 201);
    const { id, createdAt, updatedAt, ...fields } = res.data.address;
    assert.deepEqual(fields, { ...HOME, isDefault: true });
    assert.ok(createdAt && updatedAt);
    assert.deepEqual(await list(actor), [res.data.address]);
    assert.equal((await prisma.customerAddress.findUnique({ where: { id } })).userId, actor.userId);
  });

  await test('optional fields can be left out or null, text is trimmed and coordinates keep 6 decimals', async () => {
    const actor = await createActor('CUSTOMER');
    const { recipientName, phone, addressLine2, ...required } = HOME;
    const res = await save(actor, {
      ...required,
      phone: null,
      label: '  Work  ',
      latitude: 26.12345678,
      longitude: -83.98765432,
    });
    assert.equal(res.status, 201);
    const { address } = res.data;
    assert.deepEqual([address.recipientName, address.phone, address.addressLine2], [null, null, null]);
    assert.deepEqual([address.label, address.latitude, address.longitude], ['Work', 26.123457, -83.987654]);
    assert.deepEqual(await list(actor), [address]);
  });

  await test('invalid bodies are refused and save nothing', async () => {
    const actor = await createActor('CUSTOMER');
    const { label, addressLine1, city, state, postalCode, latitude, longitude } = HOME;
    const required = { label, addressLine1, city, state, postalCode, latitude, longitude };
    const invalid = [
      ...Object.keys(required).map((field) => ({ ...required, [field]: undefined })),
      { ...HOME, label: '   ' },
      { ...HOME, label: 'x'.repeat(61) },
      { ...HOME, recipientName: '' },
      { ...HOME, recipientName: 'x'.repeat(121) },
      { ...HOME, phone: 'call me' },
      { ...HOME, addressLine1: 'x'.repeat(256) },
      { ...HOME, addressLine2: 'x'.repeat(256) },
      { ...HOME, city: 'x'.repeat(81) },
      { ...HOME, state: 'x'.repeat(81) },
      { ...HOME, postalCode: 'x'.repeat(21) },
      { ...HOME, postalCode: 273001 },
      { ...HOME, latitude: 90.1 },
      { ...HOME, latitude: -90.1 },
      { ...HOME, longitude: 180.1 },
      { ...HOME, longitude: -180.1 },
      { ...HOME, latitude: '26.7651' },
      { ...HOME, latitude: null },
      { ...HOME, isDefault: 'yes' },
      { ...HOME, id: crypto.randomUUID() },
      { ...HOME, unknown: true },
      [],
      undefined,
    ];
    for (const body of invalid) {
      assert.deepEqual(outcome(await save(actor, body)), [400, 'VALIDATION_ERROR'], JSON.stringify(body));
    }
    assert.equal(await savedCount(actor), 0);
  });

  await test('customers never see or write to each other\'s addresses', async () => {
    const [first, second] = [await createActor('CUSTOMER'), await createActor('CUSTOMER')];
    const { address } = (await save(first, HOME)).data;
    assert.deepEqual(await list(second), []);

    // No way of naming another customer has any effect.
    const forged = await save(second, { ...HOME, userId: first.userId });
    assert.deepEqual(outcome(forged), [400, 'VALIDATION_ERROR']);
    const query = await api('GET', `/api/addresses?userId=${first.userId}`, { token: second.token });
    assert.deepEqual([query.status, query.data.addresses], [200, []]);

    // A new default of one customer leaves the other one's default alone.
    const other = (await save(second, { ...HOME, label: 'Mine', isDefault: true })).data.address;
    assert.deepEqual(await list(first), [address]);
    assert.deepEqual(await list(second), [other]);
  });

  await test('only a signed-in customer has access', async () => {
    const rider = await createActor('RIDER');
    for (const method of ['GET', 'POST']) {
      const body = method === 'POST' ? HOME : undefined;
      assert.deepEqual(outcome(await api(method, '/api/addresses', { body })), [401, 'UNAUTHORIZED']);
      const badToken = await api(method, '/api/addresses', { token: 'not-a-token', body });
      assert.deepEqual(outcome(badToken), [401, 'INVALID_TOKEN']);
      for (const actor of [rider, owner, admin]) {
        const res = await api(method, '/api/addresses', { token: actor.token, body });
        assert.deepEqual(outcome(res), [403, 'FORBIDDEN']);
      }
    }
    assert.equal(await prisma.customerAddress.count({ where: { userId: rider.userId } }), 0);
  });

  await test('there is one default: the first address, until another one is chosen', async () => {
    const actor = await createActor('CUSTOMER');
    const labels = async () => (await list(actor)).map((a) => [a.label, a.isDefault]);
    await save(actor, { ...HOME, label: 'A', isDefault: false });
    await save(actor, { ...HOME, label: 'B' });
    assert.deepEqual(await labels(), [['A', true], ['B', false]]);
    await save(actor, { ...HOME, label: 'C', isDefault: true });
    assert.deepEqual(await labels(), [['C', true], ['B', false], ['A', false]]);
  });

  await test('simultaneous requests keep one default and the limit', async () => {
    const actor = await createActor('CUSTOMER');
    const attempts = MAX_ADDRESSES_PER_CUSTOMER + 5;
    const results = await Promise.all(
      Array.from({ length: attempts }, (_, i) => save(actor, { ...HOME, label: `A${i}`, isDefault: true })),
    );
    assert.equal(results.filter((r) => r.status === 201).length, MAX_ADDRESSES_PER_CUSTOMER);
    for (const res of results.filter((r) => r.status !== 201)) {
      assert.deepEqual(outcome(res), [409, 'ADDRESS_LIMIT_REACHED']);
    }
    const addresses = await list(actor);
    assert.equal(addresses.length, MAX_ADDRESSES_PER_CUSTOMER);
    assert.equal(addresses.filter((a) => a.isDefault).length, 1);
  });

  const dropScratchMongo = await connectScratchMongo();
  try {
    await Promise.all([RestaurantCatalog.init(), MenuCategory.init(), MenuItem.init()]);

    await test('a newly registered customer can save an address and order with it', async () => {
      // An approved, open restaurant with a menu, and a customer that already has an address.
      env.evalModeEnabled = true;
      env.evalSecret = crypto.randomBytes(32).toString('hex');
      const seeded = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Eval-Secret': env.evalSecret },
        body: JSON.stringify({ riders: 0, restaurants: 1, customers: 1, near: NEAR }),
      });
      assert.equal(seeded.status, 200);
      const { restaurants: [kitchen], customers: [evalCustomer] } = (await seeded.json()).data;

      const registered = await api('POST', '/api/auth/register', {
        body: {
          email: `address_${crypto.randomUUID()}@example.com`,
          phone: `+1${crypto.randomInt(10 ** 12, 10 ** 13)}`,
          fullName: 'New Customer',
          password: crypto.randomUUID(),
        },
      });
      assert.equal(registered.status, 201);
      const buyer = { token: registered.data.tokens.accessToken };
      const { address } = (await save(buyer, HOME)).data;

      const orderBody = (deliveryAddressId) => ({
        restaurantId: kitchen.id,
        deliveryAddressId,
        items: [{ menuItemId: kitchen.menu[0].id, quantity: 1 }],
      });
      const placeOrder = async (actor, deliveryAddressId) => {
        const res = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': crypto.randomUUID(),
            Authorization: `Bearer ${actor.token}`,
          },
          body: JSON.stringify({ ...orderBody(deliveryAddressId), paymentMethod: 'CASH_ON_DELIVERY' }),
        });
        const { code, data } = await res.json();
        return { status: res.status, code, data };
      };

      try {
        const quote = await api('POST', '/api/orders/quote', { token: buyer.token, body: orderBody(address.id) });
        assert.equal(quote.status, 200);
        const placed = await placeOrder(buyer, address.id);
        assert.deepEqual([placed.status, placed.data?.order.status], [201, 'CONFIRMED']);
        const order = await prisma.order.findUnique({ where: { id: placed.data.order.id } });
        assert.equal(order.deliveryAddressId, address.id);
        assert.deepEqual([Number(order.deliveryLat), Number(order.deliveryLng)], [HOME.latitude, HOME.longitude]);
        for (const part of [HOME.recipientName, HOME.addressLine1, HOME.city, HOME.postalCode]) {
          assert.ok(order.deliveryAddressSnapshot.includes(part), part);
        }

        // The longest address that can be saved arrives whole, down to the postcode at the end.
        const longest = {
          label: 'L'.repeat(60),
          recipientName: 'R'.repeat(120),
          addressLine1: 'A'.repeat(255),
          addressLine2: 'B'.repeat(255),
          city: 'C'.repeat(80),
          state: 'S'.repeat(80),
          postalCode: 'P'.repeat(20),
        };
        const saved = await save(buyer, { ...HOME, ...longest });
        assert.equal(saved.status, 201);
        const toLongest = await placeOrder(buyer, saved.data.address.id);
        assert.equal(toLongest.status, 201);
        const { label, ...rest } = longest;
        const stored = await prisma.order.findUnique({ where: { id: toLongest.data.order.id } });
        assert.equal(stored.deliveryAddressSnapshot, [`[${label}]`, ...Object.values(rest)].join(', '));
        assert.equal(toLongest.data.order.deliveryAddressSnapshot, stored.deliveryAddressSnapshot);

        // Nobody can order to somebody else's address, in either direction.
        assert.deepEqual(outcome(await placeOrder(evalCustomer, address.id)), [403, 'FORBIDDEN']);
        assert.deepEqual(outcome(await placeOrder(buyer, evalCustomer.deliveryAddressId)), [403, 'FORBIDDEN']);
        assert.deepEqual(outcome(await placeOrder(buyer, crypto.randomUUID())), [404, 'ADDRESS_NOT_FOUND']);

        // The evaluation customer's own address still works, and the new endpoint lists it.
        assert.deepEqual((await list(evalCustomer)).map((a) => a.id), [evalCustomer.deliveryAddressId]);
        assert.equal((await placeOrder(evalCustomer, evalCustomer.deliveryAddressId)).status, 201);
        assert.equal(await prisma.order.count(), 3);
      } finally {
        env.evalModeEnabled = false;
        env.evalSecret = '';
        await prisma.idempotencyRecord.deleteMany({});
      }
    });
  } finally {
    await dropScratchMongo();
  }
});
