// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedStores, releaseIsolatedStores } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';
import app from '../src/app.js';
import { authenticate } from '../src/middleware/authenticate.js';
import { requireOwnership, requireRoles } from '../src/middleware/authorize.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { authRateLimiter } from '../src/middleware/rateLimiter.js';

// Supply ephemeral test secrets only in memory if not already set in backend/.env.
if (!env.jwtAccessSecret) {
  env.jwtAccessSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.jwtRefreshSecret) {
  env.jwtRefreshSecret = crypto.randomBytes(32).toString('hex');
}

async function jsonRequest(baseUrl, path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, data };
}

async function runTests() {
  const mysqlOk = await connectMySQL();
  const redisOk = await connectRedis();
  assert.equal(mysqlOk, true, 'MySQL must be connected for Milestone 2 tests.');
  assert.equal(redisOk, true, 'Redis must be connected for Milestone 2 tests.');
  await claimIsolatedStores({ prisma: getPrismaClient(), redis: getRedisClient() });

  const prisma = getPrismaClient();
  const redis = getRedisClient();

  // Clear any prior test-runner rate-limit counters for 127.0.0.1
  await redis.del('rl:auth:127.0.0.1', 'rl:api:127.0.0.1', 'rl:auth:::ffff:127.0.0.1', 'rl:api:::ffff:127.0.0.1');

  // Mount a small test-only router alongside /api to verify requireRoles and requireOwnership
  const testApp = express();
  testApp.use(express.json());
  const rbacRouter = express.Router();
  rbacRouter.get('/rider-only', authenticate, requireRoles('RIDER'), (req, res) => {
    res.json({ status: 'ok', activeRole: req.auth.activeRole });
  });
  rbacRouter.get(
    '/owned/:ownerId',
    authenticate,
    requireOwnership((req) => req.params.ownerId),
    (req, res) => {
      res.json({ status: 'ok', ownerId: req.params.ownerId });
    },
  );
  rbacRouter.get('/rate-limit-probe', authRateLimiter, (req, res) => {
    res.json({ status: 'ok' });
  });
  testApp.use('/_test_rbac', rbacRouter);
  testApp.use(app);
  testApp.use(errorHandler);

  const server = http.createServer(testApp);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const createdUserIds = [];
  const suffix = crypto.randomBytes(4).toString('hex');
  const customerEmail = `cust_${suffix}@example.com`;
  const customerPhone = `+1555${Math.floor(1000000 + Math.random() * 8999999)}`;
  const riderEmail = `rider_${suffix}@example.com`;
  const riderPhone = `+1556${Math.floor(1000000 + Math.random() * 8999999)}`;
  const password = 'StrongPassword#2026';

  try {
    console.log('1. Testing registration policy & Argon2id hashing...');
    const adminReg = await jsonRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        email: `admin_${suffix}@example.com`,
        phone: '+15550000001',
        fullName: 'Blocked Admin',
        password,
        role: 'ADMIN',
      },
    });
    assert.equal(adminReg.status, 400, 'ADMIN self-registration must be rejected');

    const ownerReg = await jsonRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        email: `owner_${suffix}@example.com`,
        phone: '+15550000002',
        fullName: 'Blocked Owner',
        password,
        role: 'RESTAURANT_OWNER',
      },
    });
    assert.equal(ownerReg.status, 400, 'RESTAURANT_OWNER self-registration must be rejected');

    const custReg = await jsonRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        email: customerEmail,
        phone: customerPhone,
        fullName: 'Test Customer',
        password,
      },
    });
    assert.equal(custReg.status, 201, 'Customer registration should succeed');
    assert.equal(custReg.data.data.user.activeRole, 'CUSTOMER');
    assert.equal(custReg.data.data.user.passwordHash, undefined, 'passwordHash must never be returned');
    createdUserIds.push(custReg.data.data.user.id);

    const dbUser = await prisma.user.findUnique({ where: { id: custReg.data.data.user.id } });
    assert.ok(dbUser.passwordHash.startsWith('$argon2id$'), 'Password must be hashed with Argon2id');

    const dupReg = await jsonRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        email: customerEmail,
        phone: '+15559998888',
        fullName: 'Duplicate Email',
        password,
      },
    });
    assert.equal(dupReg.status, 409, 'Duplicate email should return 409 Conflict');

    const riderReg = await jsonRequest(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        email: riderEmail,
        phone: riderPhone,
        fullName: 'Test Rider',
        password,
        role: 'RIDER',
        vehicleType: 'SCOOTER',
      },
    });
    assert.equal(riderReg.status, 201, 'Rider registration should succeed');
    assert.equal(riderReg.data.data.user.activeRole, 'RIDER');
    assert.equal(riderReg.data.data.user.activeRoleLabel, 'Delivery Partner');
    assert.equal(riderReg.data.data.user.riderProfile.isVerified, false, 'New rider must start unverified');
    createdUserIds.push(riderReg.data.data.user.id);

    console.log('2. Testing login, /me, and security headers...');
    const badLogin = await jsonRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: customerEmail, password: 'WrongPassword123' },
    });
    assert.equal(badLogin.status, 401);

    const login1 = await jsonRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: customerEmail, password },
      headers: { 'user-agent': 'Device-One/1.0' },
    });
    assert.equal(login1.status, 200);
    assert.equal(login1.headers.get('x-powered-by'), null, 'x-powered-by must be disabled');
    assert.equal(login1.headers.get('x-content-type-options'), 'nosniff', 'Helmet headers must be present');

    const meRes = await jsonRequest(baseUrl, '/api/auth/me', {
      token: login1.data.data.tokens.accessToken,
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.data.data.user.id, custReg.data.data.user.id);

    console.log('3. Testing atomic refresh rotation & reuse detection...');
    const rt1 = login1.data.data.tokens.refreshToken;
    const refresh1 = await jsonRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      body: { refreshToken: rt1 },
    });
    assert.equal(refresh1.status, 200, 'First refresh should succeed');
    const rt2 = refresh1.data.data.tokens.refreshToken;
    assert.notEqual(rt2, rt1, 'Refresh token must rotate');

    // Concurrent refresh race on rt2: exactly 1 succeeds, 1 detects reuse & revokes family!
    const [raceA, raceB] = await Promise.all([
      jsonRequest(baseUrl, '/api/auth/refresh', { method: 'POST', body: { refreshToken: rt2 } }),
      jsonRequest(baseUrl, '/api/auth/refresh', { method: 'POST', body: { refreshToken: rt2 } }),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
    assert.deepEqual(raceStatuses, [200, 401], 'Concurrent refresh must allow exactly 1 winner and reject the race');

    // Replaying rt1 (consumed earlier) must detect reuse and revoke the entire family
    const replay = await jsonRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      body: { refreshToken: rt1 },
    });
    assert.equal(replay.status, 401);
    assert.equal(replay.data.code, 'TOKEN_REUSE_DETECTED');

    const revokedMe = await jsonRequest(baseUrl, '/api/auth/me', {
      token: login1.data.data.tokens.accessToken,
    });
    assert.equal(revokedMe.status, 401, 'Revoked session family must invalidate access token');

    console.log('4. Testing multi-device sessions, individual revoke, revoke-others, and logout...');
    const devA = await jsonRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: customerEmail, password },
      headers: { 'user-agent': 'Phone-App/2.0' },
    });
    const devB = await jsonRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: customerEmail, password },
      headers: { 'user-agent': 'Web-Chrome/1.0' },
    });
    const devC = await jsonRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: customerEmail, password },
      headers: { 'user-agent': 'Tablet-Safari/1.0' },
    });

    const sessionsList = await jsonRequest(baseUrl, '/api/auth/sessions', {
      token: devA.data.data.tokens.accessToken,
    });
    assert.equal(sessionsList.status, 200);
    assert.ok(sessionsList.data.data.sessions.length >= 3, 'Should track separate device sessions');

    const delB = await jsonRequest(baseUrl, `/api/auth/sessions/${devB.data.data.sessionId}`, {
      method: 'DELETE',
      token: devA.data.data.tokens.accessToken,
    });
    assert.equal(delB.status, 200);

    const revokeOthers = await jsonRequest(baseUrl, '/api/auth/sessions/revoke-others', {
      method: 'POST',
      token: devA.data.data.tokens.accessToken,
    });
    assert.equal(revokeOthers.status, 200);
    assert.ok(revokeOthers.data.data.revokedCount >= 1);

    const devCCheck = await jsonRequest(baseUrl, '/api/auth/me', {
      token: devC.data.data.tokens.accessToken,
    });
    assert.equal(devCCheck.status, 401, 'Other device session should be revoked');

    const logoutRes = await jsonRequest(baseUrl, '/api/auth/logout', {
      method: 'POST',
      token: devA.data.data.tokens.accessToken,
    });
    assert.equal(logoutRes.status, 200);

    const afterLogoutMe = await jsonRequest(baseUrl, '/api/auth/me', {
      token: devA.data.data.tokens.accessToken,
    });
    assert.equal(afterLogoutMe.status, 401, 'Access token must be rejected after logout');

    console.log('5. Testing multi-role switching, RBAC, and resource ownership...');
    await prisma.userRole.create({
      data: { userId: custReg.data.data.user.id, role: 'RIDER' },
    });

    const multiLogin = await jsonRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: customerEmail, password },
    });
    assert.equal(multiLogin.data.data.user.activeRole, 'CUSTOMER');
    assert.deepEqual(multiLogin.data.data.user.roles.sort(), ['CUSTOMER', 'RIDER']);

    // Customer activeRole blocked from RIDER-only endpoint
    const blockedRider = await jsonRequest(baseUrl, '/_test_rbac/rider-only', {
      token: multiLogin.data.data.tokens.accessToken,
    });
    assert.equal(blockedRider.status, 403);

    // Switch to RIDER (owned in MySQL) -> allowed
    const switched = await jsonRequest(baseUrl, '/api/auth/switch-role', {
      method: 'POST',
      token: multiLogin.data.data.tokens.accessToken,
      body: { role: 'RIDER' },
    });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.data.user.activeRole, 'RIDER');
    assert.equal(switched.data.data.user.activeRoleLabel, 'Delivery Partner');

    const allowedRider = await jsonRequest(baseUrl, '/_test_rbac/rider-only', {
      token: switched.data.data.tokens.accessToken,
    });
    assert.equal(allowedRider.status, 200);

    // Attempt to switch to ADMIN (not owned) -> 403
    const illegalSwitch = await jsonRequest(baseUrl, '/api/auth/switch-role', {
      method: 'POST',
      token: switched.data.data.tokens.accessToken,
      body: { role: 'ADMIN' },
    });
    assert.equal(illegalSwitch.status, 403);

    // Ownership checks: owner allowed, other user blocked, ADMIN allowed
    const ownOk = await jsonRequest(baseUrl, `/_test_rbac/owned/${custReg.data.data.user.id}`, {
      token: switched.data.data.tokens.accessToken,
    });
    assert.equal(ownOk.status, 200);

    const otherForbidden = await jsonRequest(baseUrl, `/_test_rbac/owned/${riderReg.data.data.user.id}`, {
      token: switched.data.data.tokens.accessToken,
    });
    assert.equal(otherForbidden.status, 403);

    await prisma.userRole.create({
      data: { userId: custReg.data.data.user.id, role: 'ADMIN' },
    });
    const adminSwitch = await jsonRequest(baseUrl, '/api/auth/switch-role', {
      method: 'POST',
      token: switched.data.data.tokens.accessToken,
      body: { role: 'ADMIN' },
    });
    assert.equal(adminSwitch.status, 200);
    const adminBypass = await jsonRequest(baseUrl, `/_test_rbac/owned/${riderReg.data.data.user.id}`, {
      token: adminSwitch.data.data.tokens.accessToken,
    });
    assert.equal(adminBypass.status, 200, 'ADMIN activeRole should bypass ownership check');

    console.log('6. Testing activeRole preservation & revocation fallback during refresh...');
    // Switch multi-role user back to RIDER and refresh -> must preserve RIDER
    const switchToRider = await jsonRequest(baseUrl, '/api/auth/switch-role', {
      method: 'POST',
      token: adminSwitch.data.data.tokens.accessToken,
      body: { role: 'RIDER' },
    });
    assert.equal(switchToRider.status, 200);

    const refreshPreservesRider = await jsonRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      body: { refreshToken: multiLogin.data.data.tokens.refreshToken },
    });
    assert.equal(refreshPreservesRider.status, 200);
    assert.equal(refreshPreservesRider.data.data.user.activeRole, 'RIDER');
    assert.equal(refreshPreservesRider.data.data.user.activeRoleLabel, 'Delivery Partner');

    // Revoke RIDER role in MySQL while CUSTOMER still exists -> refresh must fall back to CUSTOMER
    await prisma.userRole.delete({
      where: { userId_role: { userId: custReg.data.data.user.id, role: 'RIDER' } },
    });
    const refreshFallback = await jsonRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      body: { refreshToken: refreshPreservesRider.data.data.tokens.refreshToken },
    });
    assert.equal(refreshFallback.status, 200);
    assert.equal(refreshFallback.data.data.user.activeRole, 'CUSTOMER');

    // Test user with NO CUSTOMER fallback when their only role is revoked
    const riderLogin = await jsonRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: riderEmail, password },
    });
    assert.equal(riderLogin.status, 200);
    await prisma.userRole.delete({
      where: { userId_role: { userId: riderReg.data.data.user.id, role: 'RIDER' } },
    });
    const refreshNoFallback = await jsonRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      body: { refreshToken: riderLogin.data.data.tokens.refreshToken },
    });
    assert.equal(refreshNoFallback.status, 403);

    // Restore RIDER role for rider user before cross-user session test
    await prisma.userRole.create({
      data: { userId: riderReg.data.data.user.id, role: 'RIDER' },
    });

    console.log('7. Testing expired, tampered, wrong-type JWTs & cross-user session delete...');
    const expiredAccess = jwt.sign(
      {
        sub: custReg.data.data.user.id,
        roles: ['CUSTOMER'],
        activeRole: 'CUSTOMER',
        sid: refreshFallback.data.data.sessionId,
        type: 'access',
      },
      env.jwtAccessSecret,
      { expiresIn: -10, jwtid: crypto.randomUUID(), issuer: 'tomato-live' },
    );
    const expiredRes = await jsonRequest(baseUrl, '/api/auth/me', { token: expiredAccess });
    assert.equal(expiredRes.status, 401);
    assert.equal(expiredRes.data.code, 'TOKEN_EXPIRED');

    const validTok = refreshFallback.data.data.tokens.accessToken;
    const tamperedTok = validTok.slice(0, -1) + (validTok.endsWith('a') ? 'b' : 'a');
    const tamperedRes = await jsonRequest(baseUrl, '/api/auth/me', { token: tamperedTok });
    assert.equal(tamperedRes.status, 401);
    assert.equal(tamperedRes.data.code, 'INVALID_TOKEN');

    // Wrong token-type: refreshToken passed as Bearer access token
    const wrongTypeAccess = await jsonRequest(baseUrl, '/api/auth/me', {
      token: refreshFallback.data.data.tokens.refreshToken,
    });
    assert.equal(wrongTypeAccess.status, 401);
    assert.equal(wrongTypeAccess.data.code, 'INVALID_TOKEN');

    // Wrong token-type: accessToken passed as refreshToken
    const wrongTypeRefresh = await jsonRequest(baseUrl, '/api/auth/refresh', {
      method: 'POST',
      body: { refreshToken: validTok },
    });
    assert.equal(wrongTypeRefresh.status, 401);
    assert.equal(wrongTypeRefresh.data.code, 'INVALID_TOKEN');

    // Reset auth rate-limit counter for test-only setup before Step 7's additional login
    await redis.del('rl:auth:127.0.0.1', 'rl:auth:::ffff:127.0.0.1');

    // Cross-user session deletion -> 403 FORBIDDEN
    const riderLogin2 = await jsonRequest(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { email: riderEmail, password },
    });
    assert.equal(riderLogin2.status, 200);
    const crossDelete = await jsonRequest(
      baseUrl,
      `/api/auth/sessions/${riderLogin2.data.data.sessionId}`,
      {
        method: 'DELETE',
        token: validTok,
      },
    );
    assert.equal(crossDelete.status, 403);

    console.log('8. Testing rate-limiter fallback when Redis is unavailable...');
    await disconnectRedis();
    for (let i = 0; i < 20; i += 1) {
      const okProbe = await jsonRequest(baseUrl, '/_test_rbac/rate-limit-probe');
      assert.equal(okProbe.status, 200, `In-memory fallback request ${i + 1} should succeed`);
    }
    const blockedProbe = await jsonRequest(baseUrl, '/_test_rbac/rate-limit-probe');
    assert.equal(blockedProbe.status, 429, 'In-memory fallback must enforce 429 when Redis is down');
    assert.equal(blockedProbe.data.code, 'RATE_LIMITED');
    await connectRedis();

    console.log('SUCCESS: All Milestone 2 authentication, session, role-switching, RBAC, and fallback tests passed.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    const cleanupRedis = getRedisClient();
    if (!cleanupRedis || cleanupRedis.status !== 'ready') {
      await connectRedis().catch(() => {});
    }
    const activeRedis = getRedisClient();
    for (const userId of createdUserIds) {
      if (activeRedis && activeRedis.status === 'ready') {
        const fams = await activeRedis.smembers(`auth:user:sessions:${userId}`);
        if (fams.length > 0) {
          await activeRedis.del(...fams.map((f) => `auth:session:${f}`));
        }
        await activeRedis.del(`auth:user:sessions:${userId}`);
      }
      await prisma.user.delete({ where: { id: userId } }).catch(() => {});
    }
    if (activeRedis && activeRedis.status === 'ready') {
      await activeRedis.del('rl:auth:127.0.0.1', 'rl:api:127.0.0.1', 'rl:auth:::ffff:127.0.0.1', 'rl:api:::ffff:127.0.0.1');
    }
    await releaseIsolatedStores(getRedisClient());
    await disconnectRedis();
    await disconnectMySQL();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
