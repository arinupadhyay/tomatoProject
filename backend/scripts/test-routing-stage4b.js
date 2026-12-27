import './lib/isolatedStores.js'; // must stay first: this suite only uses fakes, and never the app's stores
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../src/config/env.js';
import {
  GOOGLE_ROUTES_ENDPOINT,
  GOOGLE_ROUTES_FIELD_MASK,
  GoogleMapsRoutesAdapter,
  parseGoogleDurationSeconds,
} from '../src/routing/googleMapsRoutes.adapter.js';
import { mockRoutingAdapter } from '../src/routing/mockRouting.adapter.js';
import {
  ROUTING_ERROR_CODES,
  RoutingError,
  getRoutingProvider,
  listRegisteredRoutingProviders,
} from '../src/routing/routingProvider.interface.js';
import {
  __getInFlightCountForTests,
  buildRoutingCacheKey,
  computeRoute,
  getRoutingCacheTtlSec,
} from '../src/services/routing.service.js';
import { validateCoordinates } from '../src/utils/orderPricing.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_API_KEY = 'FAKE_TEST_KEY_DO_NOT_LEAK_12345';

function createFakeRedis() {
  const store = new Map();
  const ttls = new Map();
  return {
    status: 'ready',
    store,
    ttls,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value, mode, ttl) {
      assert.equal(mode, 'EX');
      store.set(key, value);
      ttls.set(key, ttl);
      return 'OK';
    },
  };
}

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

async function runTests() {
  console.log('1. [UNIT] Coordinate validation: (0,0) valid, missing vs invalid distinct...');
  const zeroCoords = validateCoordinates(0, 0, 'origin');
  assert.deepEqual(zeroCoords, { lat: 0, lng: 0 });
  assert.deepEqual(validateCoordinates(-90, -180), { lat: -90, lng: -180 });
  assert.deepEqual(validateCoordinates(90, 180), { lat: 90, lng: 180 });

  for (const [lat, lng] of [[null, 77.5], [12.9, undefined], ['', 77.5], [12.9, '   ']]) {
    assert.throws(
      () => validateCoordinates(lat, lng, 'origin'),
      (e) => e.code === 'MISSING_COORDINATES' && e.statusCode === 400,
    );
  }
  for (const [lat, lng] of [
    [Number.NaN, 77.5],
    [12.9, Number.POSITIVE_INFINITY],
    [90.1, 77.5],
    [-90.1, 77.5],
    [12.9, 180.1],
    [12.9, -180.1],
    ['not-a-number', 77.5],
  ]) {
    assert.throws(
      () => validateCoordinates(lat, lng, 'origin'),
      (e) => e.code === 'INVALID_COORDINATES' && e.statusCode === 400,
    );
  }

  console.log('2. [UNIT] Mock routing provider contract & determinism...');
  assert.ok(listRegisteredRoutingProviders().includes('mock_routing'));
  assert.ok(listRegisteredRoutingProviders().includes('google_routes'));

  const origin = { lat: 12.9716, lng: 77.5946 };
  const destination = { lat: 12.9352, lng: 77.6245 };

  const mockTraffic1 = await mockRoutingAdapter.computeRoute({
    origin,
    destination,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_AWARE',
  });
  const mockTraffic2 = await mockRoutingAdapter.computeRoute({
    origin,
    destination,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_AWARE',
  });
  const mockStatic = await mockRoutingAdapter.computeRoute({
    origin,
    destination,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_UNAWARE',
  });

  assert.equal(mockTraffic1.provider, 'mock_routing');
  assert.equal(mockTraffic1.routeSource, 'MOCK_ROUTING');
  assert.equal(mockTraffic1.isSimulated, true);
  assert.equal(mockTraffic1.isApproximate, true);
  assert.equal(mockTraffic1.distanceMeters, mockTraffic2.distanceMeters);
  assert.equal(mockTraffic1.durationSeconds, mockTraffic2.durationSeconds);
  assert.equal(mockTraffic1.encodedPolyline, mockTraffic2.encodedPolyline);
  assert.ok(mockTraffic1.durationSeconds >= mockStatic.durationSeconds);

  // (0,0) works through mock provider
  const zeroRoute = await mockRoutingAdapter.computeRoute({
    origin: { lat: 0, lng: 0 },
    destination: { lat: 0, lng: 0 },
  });
  assert.equal(zeroRoute.distanceMeters, 0);
  assert.equal(zeroRoute.durationSeconds, 0);

  console.log('3. [UNIT - MOCKED FETCH] Google adapter request construction & field mask...');
  assert.equal(parseGoogleDurationSeconds('542s'), 542);
  assert.equal(parseGoogleDurationSeconds('542.6s'), 543);
  assert.equal(parseGoogleDurationSeconds('invalid'), null);

  let capturedUrl = null;
  let capturedOptions = null;
  const googleAdapter = new GoogleMapsRoutesAdapter({
    apiKey: FAKE_API_KEY,
    timeoutMs: 1000,
    maxRetries: 1,
    baseBackoffMs: 1,
    fetchImpl: async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return makeJsonResponse(200, {
        routes: [
          {
            distanceMeters: 4250,
            duration: '640s',
            staticDuration: '520s',
            polyline: { encodedPolyline: 'enc_abc_123' },
          },
        ],
      });
    },
  });

  const googleRes = await googleAdapter.computeRoute({
    origin,
    destination,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_AWARE',
  });

  assert.equal(capturedUrl, GOOGLE_ROUTES_ENDPOINT);
  assert.equal(capturedOptions.method, 'POST');
  assert.equal(capturedOptions.headers['X-Goog-Api-Key'], FAKE_API_KEY);
  assert.equal(capturedOptions.headers['X-Goog-FieldMask'], GOOGLE_ROUTES_FIELD_MASK);
  const parsedBody = JSON.parse(capturedOptions.body);
  assert.deepEqual(parsedBody.origin.location.latLng, { latitude: origin.lat, longitude: origin.lng });
  assert.deepEqual(parsedBody.destination.location.latLng, {
    latitude: destination.lat,
    longitude: destination.lng,
  });
  assert.equal(parsedBody.travelMode, 'TWO_WHEELER');
  assert.equal(parsedBody.routingPreference, 'TRAFFIC_AWARE');
  assert.ok(!JSON.stringify(googleRes).includes(FAKE_API_KEY));
  assert.equal(googleRes.provider, 'google_routes');
  assert.equal(googleRes.routeSource, 'GOOGLE_ROUTES');
  assert.equal(googleRes.isApproximate, false);
  assert.equal(googleRes.isSimulated, false);
  assert.equal(googleRes.distanceMeters, 4250);
  assert.equal(googleRes.durationSeconds, 640);
  assert.equal(googleRes.staticDurationSeconds, 520);
  assert.equal(googleRes.encodedPolyline, 'enc_abc_123');

  console.log('4. [UNIT - MOCKED FETCH] Transient retry (timeout/network/429/5xx) & permanent errors...');
  // Timeout retries once and succeeds on attempt 2
  let timeoutCalls = 0;
  const retrySuccessAdapter = new GoogleMapsRoutesAdapter({
    apiKey: FAKE_API_KEY,
    timeoutMs: 500,
    maxRetries: 1,
    baseBackoffMs: 1,
    fetchImpl: async () => {
      timeoutCalls += 1;
      if (timeoutCalls === 1) {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      return makeJsonResponse(200, {
        routes: [{ distanceMeters: 1000, duration: '120s', staticDuration: '100s' }],
      });
    },
  });
  const retryOk = await retrySuccessAdapter.computeRoute({ origin, destination });
  assert.equal(timeoutCalls, 2);
  assert.equal(retryOk.distanceMeters, 1000);

  // Network error redacts API key and classifies as transient
  let netCalls = 0;
  const netFailAdapter = new GoogleMapsRoutesAdapter({
    apiKey: FAKE_API_KEY,
    timeoutMs: 500,
    maxRetries: 1,
    baseBackoffMs: 1,
    fetchImpl: async () => {
      netCalls += 1;
      throw new Error(`fetch failed with key ${FAKE_API_KEY}`);
    },
  });
  await assert.rejects(
    () => netFailAdapter.computeRoute({ origin, destination }),
    (e) => {
      assert.equal(netCalls, 2);
      assert.equal(e instanceof RoutingError, true);
      assert.equal(e.isTransient, true);
      assert.equal(e.code, ROUTING_ERROR_CODES.PROVIDER_NETWORK_ERROR);
      assert.ok(!e.message.includes(FAKE_API_KEY));
      assert.ok(e.message.includes('[REDACTED]'));
      return true;
    },
  );

  // HTTP 429 & 503 are transient and retried once
  for (const [status, expectedCode] of [
    [429, ROUTING_ERROR_CODES.PROVIDER_RATE_LIMITED],
    [503, ROUTING_ERROR_CODES.PROVIDER_SERVER_ERROR],
  ]) {
    let calls = 0;
    const adapter = new GoogleMapsRoutesAdapter({
      apiKey: FAKE_API_KEY,
      timeoutMs: 500,
      maxRetries: 1,
      baseBackoffMs: 1,
      fetchImpl: async () => {
        calls += 1;
        return makeJsonResponse(status, { error: { message: 'busy' } });
      },
    });
    await assert.rejects(
      () => adapter.computeRoute({ origin, destination }),
      (e) => e.isTransient === true && e.code === expectedCode && calls === 2,
    );
  }

  // Permanent errors (400, 401, 403, 404, empty routes, missing key) do NOT retry
  for (const [status, expectedCode] of [
    [400, ROUTING_ERROR_CODES.INVALID_REQUEST],
    [401, ROUTING_ERROR_CODES.AUTH_ERROR],
    [403, ROUTING_ERROR_CODES.AUTH_ERROR],
    [404, ROUTING_ERROR_CODES.NO_ROUTE_FOUND],
  ]) {
    let calls = 0;
    const adapter = new GoogleMapsRoutesAdapter({
      apiKey: FAKE_API_KEY,
      timeoutMs: 500,
      maxRetries: 1,
      baseBackoffMs: 1,
      fetchImpl: async () => {
        calls += 1;
        return makeJsonResponse(status, { error: { message: 'perm' } });
      },
    });
    await assert.rejects(
      () => adapter.computeRoute({ origin, destination }),
      (e) => e.isTransient === false && e.code === expectedCode && calls === 1,
    );
  }

  const noRouteAdapter = new GoogleMapsRoutesAdapter({
    apiKey: FAKE_API_KEY,
    timeoutMs: 500,
    maxRetries: 1,
    baseBackoffMs: 1,
    fetchImpl: async () => makeJsonResponse(200, { routes: [] }),
  });
  await assert.rejects(
    () => noRouteAdapter.computeRoute({ origin, destination }),
    (e) => e.isTransient === false && e.code === ROUTING_ERROR_CODES.NO_ROUTE_FOUND,
  );

  const missingKeyAdapter = new GoogleMapsRoutesAdapter({ apiKey: '' });
  await assert.rejects(
    () => missingKeyAdapter.computeRoute({ origin, destination }),
    (e) => e.isTransient === false && e.code === ROUTING_ERROR_CODES.CONFIG_ERROR,
  );

  console.log('5. [UNIT - MOCKED REDIS] Cache hit/miss, TTLs, key separation & provenance...');
  const fakeRedis = createFakeRedis();
  let providerCalls = 0;
  const countingProvider = {
    provider: 'google_routes',
    async computeRoute(params) {
      providerCalls += 1;
      return {
        provider: 'google_routes',
        routeSource: 'GOOGLE_ROUTES',
        isApproximate: false,
        isSimulated: false,
        travelMode: params.travelMode,
        routingPreference: params.routingPreference,
        distanceMeters: 3333,
        durationSeconds: params.routingPreference === 'TRAFFIC_AWARE' ? 500 : 400,
        staticDurationSeconds: 400,
        encodedPolyline: 'poly_xyz',
        fetchedAt: '2026-12-25T00:00:00.000Z',
      };
    },
  };

  const trafficKey = buildRoutingCacheKey({
    provider: 'google_routes',
    origin,
    destination,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_AWARE',
    configTag: 'fm4',
  });
  const staticKey = buildRoutingCacheKey({
    provider: 'google_routes',
    origin,
    destination,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_UNAWARE',
    configTag: 'fm4',
  });
  assert.notEqual(trafficKey, staticKey);
  assert.ok(!trafficKey.includes(FAKE_API_KEY));
  assert.equal(getRoutingCacheTtlSec('TRAFFIC_AWARE', env), env.routingTrafficCacheTtlSec);
  assert.equal(getRoutingCacheTtlSec('TRAFFIC_UNAWARE', env), env.routingStaticCacheTtlSec);

  const r1 = await computeRoute(
    { origin, destination, travelMode: 'TWO_WHEELER', routingPreference: 'TRAFFIC_AWARE' },
    { providerImpl: countingProvider, redisClient: fakeRedis },
  );
  assert.equal(r1.cacheHit, false);
  assert.equal(r1.routeSource, 'GOOGLE_ROUTES');
  assert.equal(r1.isApproximate, false);
  assert.equal(providerCalls, 1);
  assert.equal(fakeRedis.ttls.get(trafficKey), env.routingTrafficCacheTtlSec);

  const r2 = await computeRoute(
    { origin, destination, travelMode: 'TWO_WHEELER', routingPreference: 'TRAFFIC_AWARE' },
    { providerImpl: countingProvider, redisClient: fakeRedis },
  );
  assert.equal(r2.cacheHit, true);
  assert.equal(r2.routeSource, 'GOOGLE_ROUTES'); // preserved provenance!
  assert.equal(r2.isApproximate, false);
  assert.equal(providerCalls, 1);

  const rStatic = await computeRoute(
    { origin, destination, travelMode: 'TWO_WHEELER', routingPreference: 'TRAFFIC_UNAWARE' },
    { providerImpl: countingProvider, redisClient: fakeRedis },
  );
  assert.equal(rStatic.cacheHit, false);
  assert.equal(providerCalls, 2);
  assert.equal(fakeRedis.ttls.get(staticKey), env.routingStaticCacheTtlSec);

  // 6-decimal precision: coordinates differing only beyond 4 decimals must NOT share a cache entry
  const precisionRedis = createFakeRedis();
  let precisionCalls = 0;
  const precisionProvider = {
    provider: 'google_routes',
    async computeRoute(params) {
      precisionCalls += 1;
      return {
        provider: 'google_routes',
        routeSource: 'GOOGLE_ROUTES',
        isApproximate: false,
        isSimulated: false,
        travelMode: params.travelMode,
        routingPreference: params.routingPreference,
        distanceMeters: 1500 + precisionCalls,
        durationSeconds: 200,
        staticDurationSeconds: 180,
        encodedPolyline: 'poly_prec',
        fetchedAt: '2026-12-25T00:00:00.000Z',
      };
    },
  };

  const coordA = { lat: 12.971601, lng: 77.594601 };
  const coordB = { lat: 12.971649, lng: 77.594601 }; // differs only at 5th/6th decimal
  const keyA = buildRoutingCacheKey({
    provider: 'google_routes',
    origin: coordA,
    destination,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_AWARE',
    configTag: 'fm4',
  });
  const keyB = buildRoutingCacheKey({
    provider: 'google_routes',
    origin: coordB,
    destination,
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_AWARE',
    configTag: 'fm4',
  });
  assert.notEqual(keyA, keyB);
  assert.ok(keyA.includes('12.971601,77.594601'));
  assert.ok(keyB.includes('12.971649,77.594601'));

  const p1 = await computeRoute({ origin: coordA, destination }, { providerImpl: precisionProvider, redisClient: precisionRedis });
  const p2 = await computeRoute({ origin: coordB, destination }, { providerImpl: precisionProvider, redisClient: precisionRedis });
  assert.equal(p1.cacheHit, false);
  assert.equal(p2.cacheHit, false);
  assert.equal(precisionCalls, 2);

  // Identical 6-decimal coordinates (even if differing beyond 6th decimal) share a cache entry
  const coordAExact = { lat: 12.9716012, lng: 77.5946011 };
  const p3 = await computeRoute({ origin: coordAExact, destination }, { providerImpl: precisionProvider, redisClient: precisionRedis });
  assert.equal(p3.cacheHit, true);
  assert.equal(p3.provider, 'google_routes');
  assert.equal(p3.routeSource, 'GOOGLE_ROUTES');
  assert.equal(p3.isApproximate, false);
  assert.equal(p3.isSimulated, false);
  assert.equal(precisionCalls, 2);

  // Negative zero normalization at 6 decimal places
  const negZeroKey = buildRoutingCacheKey({
    provider: 'google_routes',
    origin: { lat: -0, lng: -0.0000001 },
    destination: { lat: 0, lng: -0 },
    travelMode: 'TWO_WHEELER',
    routingPreference: 'TRAFFIC_AWARE',
    configTag: 'fm4',
  });
  assert.ok(negZeroKey.includes(':0.000000,0.000000:0.000000,0.000000'));
  assert.ok(!negZeroKey.includes('-0.000000'));

  console.log('6. [UNIT] In-flight deduplication & invalid coords never hit provider...');
  let dedupCalls = 0;
  const slowProvider = {
    provider: 'google_routes',
    async computeRoute(params) {
      dedupCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return {
        provider: 'google_routes',
        routeSource: 'GOOGLE_ROUTES',
        isApproximate: false,
        isSimulated: false,
        travelMode: params.travelMode,
        routingPreference: params.routingPreference,
        distanceMeters: 2100,
        durationSeconds: 300,
        staticDurationSeconds: 280,
        encodedPolyline: 'poly_dedup',
        fetchedAt: new Date().toISOString(),
      };
    },
  };

  const emptyRedis = createFakeRedis();
  const [d1, d2, d3] = await Promise.all([
    computeRoute({ origin: { lat: 12.91, lng: 77.61 }, destination }, { providerImpl: slowProvider, redisClient: emptyRedis }),
    computeRoute({ origin: { lat: 12.91, lng: 77.61 }, destination }, { providerImpl: slowProvider, redisClient: emptyRedis }),
    computeRoute({ origin: { lat: 12.91, lng: 77.61 }, destination }, { providerImpl: slowProvider, redisClient: emptyRedis }),
  ]);
  assert.equal(dedupCalls, 1);
  assert.equal(d1.distanceMeters, 2100);
  assert.equal(d2.distanceMeters, 2100);
  assert.equal(d3.distanceMeters, 2100);
  assert.equal(__getInFlightCountForTests(), 0);

  // Invalid coords rejected before calling provider
  let invalidCalls = 0;
  await assert.rejects(
    () =>
      computeRoute(
        { origin: { lat: 999, lng: 77 }, destination },
        {
          providerImpl: {
            provider: 'google_routes',
            async computeRoute() {
              invalidCalls += 1;
            },
          },
          redisClient: emptyRedis,
        },
      ),
    (e) => e.code === 'INVALID_COORDINATES' && invalidCalls === 0,
  );

  console.log('7. [UNIT] Production mock-provider rejection...');
  assert.throws(
    () => getRoutingProvider('mock_routing', { nodeEnv: 'production' }),
    (e) => e.code === ROUTING_ERROR_CODES.MOCK_FORBIDDEN_IN_PRODUCTION,
  );

  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    await assert.rejects(
      () => mockRoutingAdapter.computeRoute({ origin, destination }),
      (e) => e.code === ROUTING_ERROR_CODES.MOCK_FORBIDDEN_IN_PRODUCTION,
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }

  console.log('8. [UNIT] Redis unavailable graceful degradation...');
  const brokenRedis = {
    status: 'ready',
    async get() {
      throw new Error('Redis read failed');
    },
    async set() {
      throw new Error('Redis write failed');
    },
  };
  const noRedisResult = await computeRoute(
    { origin, destination },
    { providerImpl: mockRoutingAdapter, redisClient: null },
  );
  assert.equal(noRedisResult.cacheHit, false);
  assert.equal(noRedisResult.routeSource, 'MOCK_ROUTING');

  const brokenRedisResult = await computeRoute(
    { origin, destination },
    { providerImpl: mockRoutingAdapter, redisClient: brokenRedis },
  );
  assert.equal(brokenRedisResult.cacheHit, false);
  assert.equal(brokenRedisResult.routeSource, 'MOCK_ROUTING');

  console.log('9. [UNIT] Verify no routing module imports Prisma or DB transactions...');
  const routingFiles = [
    path.resolve(__dirname, '../src/routing/routingProvider.interface.js'),
    path.resolve(__dirname, '../src/routing/mockRouting.adapter.js'),
    path.resolve(__dirname, '../src/routing/googleMapsRoutes.adapter.js'),
    path.resolve(__dirname, '../src/services/routing.service.js'),
  ];
  for (const file of routingFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!content.includes('$transaction'), `${path.basename(file)} must not use $transaction`);
    assert.ok(!content.includes('mysql.js'), `${path.basename(file)} must not import mysql.js`);
    assert.ok(!content.includes('@prisma/client'), `${path.basename(file)} must not import @prisma/client`);
  }

  console.log('\nPASS: Stage 4B routing tests passed (mocked fetch & Redis; no live Google API calls).');
}

runTests().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
