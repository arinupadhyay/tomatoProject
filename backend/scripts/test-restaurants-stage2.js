// Must stay first: refuses anything but throwaway stores, before any app module reads the env.
import { claimIsolatedStores, releaseIsolatedStores } from './lib/isolatedStores.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { env } from '../src/config/env.js';
import { connectMySQL, disconnectMySQL, getPrismaClient } from '../src/config/mysql.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../src/config/redis.js';
import app from '../src/app.js';

if (!env.jwtAccessSecret) {
  env.jwtAccessSecret = crypto.randomBytes(32).toString('hex');
}
if (!env.jwtRefreshSecret) {
  env.jwtRefreshSecret = crypto.randomBytes(32).toString('hex');
}

async function jsonRequest(baseUrl, path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function registerAndLogin(baseUrl, { email, phone, fullName, password }) {
  const reg = await jsonRequest(baseUrl, '/api/auth/register', {
    method: 'POST',
    body: { email, phone, fullName, password },
  });
  assert.equal(reg.status, 201, `Registration failed for ${email}`);
  return reg.data.data;
}

async function runTests() {
  const mysqlOk = await connectMySQL();
  const redisOk = await connectRedis();
  assert.equal(mysqlOk, true, 'MySQL must be connected');
  assert.equal(redisOk, true, 'Redis must be connected');
  await claimIsolatedStores({ prisma: getPrismaClient(), redis: getRedisClient() });

  const prisma = getPrismaClient();
  const redis = getRedisClient();
  await redis.del('rl:auth:127.0.0.1', 'rl:api:127.0.0.1', 'rl:auth:::ffff:127.0.0.1', 'rl:api:::ffff:127.0.0.1');

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = crypto.randomBytes(4).toString('hex');
  const password = 'StrongPassword#2026';
  const createdUserIds = [];
  const createdRestaurantIds = [];

  try {
    console.log('1. Creating test users (owner, admin, outsider, and 3 staff users)...');
    const ownerAuth = await registerAndLogin(baseUrl, {
      email: `owner_${suffix}@example.com`,
      phone: `+1601${Math.floor(1000000 + Math.random() * 8999999)}`,
      fullName: 'Owner User',
      password,
    });
    createdUserIds.push(ownerAuth.user.id);

    const adminAuth = await registerAndLogin(baseUrl, {
      email: `admin_${suffix}@example.com`,
      phone: `+1602${Math.floor(1000000 + Math.random() * 8999999)}`,
      fullName: 'Admin User',
      password,
    });
    createdUserIds.push(adminAuth.user.id);
    await prisma.userRole.create({ data: { userId: adminAuth.user.id, role: 'ADMIN' } });
    const adminSwitched = await jsonRequest(baseUrl, '/api/auth/switch-role', {
      method: 'POST',
      token: adminAuth.tokens.accessToken,
      body: { role: 'ADMIN' },
    });
    assert.equal(adminSwitched.status, 200);
    const adminToken = adminSwitched.data.data.tokens.accessToken;

    const outsiderAuth = await registerAndLogin(baseUrl, {
      email: `outsider_${suffix}@example.com`,
      phone: `+1603${Math.floor(1000000 + Math.random() * 8999999)}`,
      fullName: 'Outsider User',
      password,
    });
    createdUserIds.push(outsiderAuth.user.id);

    const managerAuth = await registerAndLogin(baseUrl, {
      email: `mgr_${suffix}@example.com`,
      phone: `+1604${Math.floor(1000000 + Math.random() * 8999999)}`,
      fullName: 'Manager Staff',
      password,
    });
    createdUserIds.push(managerAuth.user.id);

    const menuEditorAuth = await registerAndLogin(baseUrl, {
      email: `menu_${suffix}@example.com`,
      phone: `+1605${Math.floor(1000000 + Math.random() * 8999999)}`,
      fullName: 'Menu Editor Staff',
      password,
    });
    createdUserIds.push(menuEditorAuth.user.id);

    const orderOpAuth = await registerAndLogin(baseUrl, {
      email: `op_${suffix}@example.com`,
      phone: `+1606${Math.floor(1000000 + Math.random() * 8999999)}`,
      fullName: 'Order Operator Staff',
      password,
    });
    createdUserIds.push(orderOpAuth.user.id);

    console.log('2. Testing restaurant application & fail-closed defaults...');
    const createRes = await jsonRequest(baseUrl, '/api/restaurants', {
      method: 'POST',
      token: ownerAuth.tokens.accessToken,
      body: {
        name: `Tomato Bistro ${suffix}`,
        addressLine: '123 MG Road',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
        avgPrepTimeMin: 25,
      },
    });
    assert.equal(createRes.status, 201);
    const restaurantId = createRes.data.data.restaurant.id;
    createdRestaurantIds.push(restaurantId);
    assert.equal(createRes.data.data.restaurant.verificationStatus, 'PENDING_REVIEW');
    assert.equal(createRes.data.data.restaurant.isActive, false);
    assert.equal(createRes.data.data.restaurant.isOpen, false);
    assert.equal(createRes.data.data.restaurant.isDiscoverable, false);
    assert.equal(createRes.data.data.catalogSync.status, 'PENDING');

    // Non-admin cannot verify
    const nonAdminVerify = await jsonRequest(
      baseUrl,
      `/api/admin/restaurants/${restaurantId}/verify`,
      {
        method: 'PATCH',
        token: ownerAuth.tokens.accessToken,
        body: { action: 'APPROVE' },
      },
    );
    assert.equal(nonAdminVerify.status, 403);

    // Duplicate restaurant application for same name+address+city rejected (409)
    const dupApp = await jsonRequest(baseUrl, '/api/restaurants', {
      method: 'POST',
      token: ownerAuth.tokens.accessToken,
      body: {
        name: `Tomato Bistro ${suffix}`,
        addressLine: '123 MG Road',
        city: 'Bengaluru',
        latitude: 12.9716,
        longitude: 77.5946,
      },
    });
    assert.equal(dupApp.status, 409);

    // Mass-assignment / unknown field rejected by Zod .strict() (400)
    const massAssign = await jsonRequest(baseUrl, '/api/restaurants', {
      method: 'POST',
      token: ownerAuth.tokens.accessToken,
      body: {
        name: `Tomato MassAssign ${suffix}`,
        addressLine: '789 Koramangala',
        city: 'Bengaluru',
        latitude: 12.9352,
        longitude: 77.6245,
        verificationStatus: 'APPROVED',
        isActive: true,
      },
    });
    assert.equal(massAssign.status, 400);

    console.log('3. Testing admin approval & atomic RESTAURANT_OWNER role grant...');
    const approveRes = await jsonRequest(
      baseUrl,
      `/api/admin/restaurants/${restaurantId}/verify`,
      {
        method: 'PATCH',
        token: adminToken,
        body: { action: 'APPROVE' },
      },
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.data.data.restaurant.verificationStatus, 'APPROVED');
    assert.equal(approveRes.data.data.restaurant.isActive, true);
    assert.equal(approveRes.data.data.restaurant.isDiscoverable, true);

    // Owner switches to newly granted RESTAURANT_OWNER role
    const switchOwner = await jsonRequest(baseUrl, '/api/auth/switch-role', {
      method: 'POST',
      token: ownerAuth.tokens.accessToken,
      body: { role: 'RESTAURANT_OWNER' },
    });
    assert.equal(switchOwner.status, 200);
    const ownerToken = switchOwner.data.data.tokens.accessToken;

    // Second restaurant approval for same owner must not fail on duplicate UserRole
    const createRes2 = await jsonRequest(baseUrl, '/api/restaurants', {
      method: 'POST',
      token: ownerToken,
      body: {
        name: `Tomato Cafe ${suffix}`,
        addressLine: '456 Indiranagar',
        city: 'Bengaluru',
        latitude: 12.9784,
        longitude: 77.6408,
      },
    });
    assert.equal(createRes2.status, 201);
    createdRestaurantIds.push(createRes2.data.data.restaurant.id);

    const approveRes2 = await jsonRequest(
      baseUrl,
      `/api/admin/restaurants/${createRes2.data.data.restaurant.id}/verify`,
      {
        method: 'PATCH',
        token: adminToken,
        body: { action: 'APPROVE' },
      },
    );
    assert.equal(approveRes2.status, 200);

    console.log('4. Testing ownership isolation, profile update, and open status...');
    const outsiderGet = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}`, {
      token: outsiderAuth.tokens.accessToken,
    });
    assert.equal(outsiderGet.status, 403);

    const patchProfile = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}`, {
      method: 'PATCH',
      token: ownerToken,
      body: { avgPrepTimeMin: 18 },
    });
    assert.equal(patchProfile.status, 200);
    assert.equal(patchProfile.data.data.restaurant.avgPrepTimeMin, 18);

    const openRes = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/status`, {
      method: 'PATCH',
      token: ownerToken,
      body: { isOpen: true },
    });
    assert.equal(openRes.status, 200);
    assert.equal(openRes.data.data.restaurant.isOpen, true);

    console.log('5. Testing staff assignment, role scopes (MANAGER, MENU_EDITOR, ORDER_OPERATOR), and removal...');
    const addMgr = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/staff`, {
      method: 'POST',
      token: ownerToken,
      body: { userId: managerAuth.user.id, staffRole: 'MANAGER' },
    });
    assert.equal(addMgr.status, 201);
    const mgrStaffId = addMgr.data.data.staff.id;

    // MANAGER cannot assign another MANAGER (privilege escalation blocked)
    const mgrAssignMgr = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/staff`, {
      method: 'POST',
      token: managerAuth.tokens.accessToken,
      body: { userId: outsiderAuth.user.id, staffRole: 'MANAGER' },
    });
    assert.equal(mgrAssignMgr.status, 403);

    // MANAGER cannot modify or remove their own staff record
    const mgrSelfPatch = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurantId}/staff/${mgrStaffId}`,
      {
        method: 'PATCH',
        token: managerAuth.tokens.accessToken,
        body: { isActive: false },
      },
    );
    assert.equal(mgrSelfPatch.status, 403);

    const addMenu = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/staff`, {
      method: 'POST',
      token: managerAuth.tokens.accessToken, // MANAGER can invite MENU_EDITOR
      body: { email: menuEditorAuth.user.email, staffRole: 'MENU_EDITOR' },
    });
    assert.equal(addMenu.status, 201);
    const menuStaffId = addMenu.data.data.staff.id;

    // MANAGER cannot promote MENU_EDITOR to MANAGER
    const mgrPromote = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurantId}/staff/${menuStaffId}`,
      {
        method: 'PATCH',
        token: managerAuth.tokens.accessToken,
        body: { staffRole: 'MANAGER' },
      },
    );
    assert.equal(mgrPromote.status, 403);

    // Cross-restaurant staff isolation: restaurant2 cannot mutate restaurant1's staffId
    const restaurant2Id = createRes2.data.data.restaurant.id;
    const crossStaffPatch = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurant2Id}/staff/${menuStaffId}`,
      {
        method: 'PATCH',
        token: ownerToken,
        body: { staffRole: 'ORDER_OPERATOR' },
      },
    );
    assert.equal(crossStaffPatch.status, 404);

    // Past temporaryClosedUntil rejected (400)
    const pastClose = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/status`, {
      method: 'PATCH',
      token: ownerToken,
      body: { temporaryClosedUntil: '2020-01-01T00:00:00.000Z' },
    });
    assert.equal(pastClose.status, 400);

    const addOp = await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/staff`, {
      method: 'POST',
      token: ownerToken,
      body: { userId: orderOpAuth.user.id, staffRole: 'ORDER_OPERATOR' },
    });
    assert.equal(addOp.status, 201);
    const opStaffId = addOp.data.data.staff.id;

    // MENU_EDITOR: can view, cannot update profile/status/staff
    assert.equal(
      (await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}`, { token: menuEditorAuth.tokens.accessToken })).status,
      200,
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}`, {
          method: 'PATCH',
          token: menuEditorAuth.tokens.accessToken,
          body: { city: 'Mumbai' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/status`, {
          method: 'PATCH',
          token: menuEditorAuth.tokens.accessToken,
          body: { isOpen: false },
        })
      ).status,
      403,
    );

    // ORDER_OPERATOR: can update availability/temporary closure, cannot edit profile or staff
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/status`, {
          method: 'PATCH',
          token: orderOpAuth.tokens.accessToken,
          body: {
            isOpen: false,
            temporaryClosedUntil: new Date(Date.now() + 3600000).toISOString(),
            closureReason: 'Kitchen maintenance',
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}`, {
          method: 'PATCH',
          token: orderOpAuth.tokens.accessToken,
          body: { city: 'Mumbai' },
        })
      ).status,
      403,
    );

    // Remove ORDER_OPERATOR -> loses access immediately
    const delOp = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurantId}/staff/${opStaffId}`,
      { method: 'DELETE', token: ownerToken },
    );
    assert.equal(delOp.status, 200);
    assert.equal(
      (await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}`, { token: orderOpAuth.tokens.accessToken })).status,
      403,
    );

    console.log('6. Testing suspension blocks re-opening...');
    const suspendRes = await jsonRequest(
      baseUrl,
      `/api/admin/restaurants/${restaurantId}/verify`,
      {
        method: 'PATCH',
        token: adminToken,
        body: { action: 'SUSPEND', rejectionReason: 'Compliance hold' },
      },
    );
    assert.equal(suspendRes.status, 200);
    assert.equal(suspendRes.data.data.restaurant.isActive, false);
    assert.equal(suspendRes.data.data.restaurant.isOpen, false);
    assert.equal(suspendRes.data.data.restaurant.isDiscoverable, false);

    const reopenBlocked = await jsonRequest(
      baseUrl,
      `/api/restaurants/${restaurantId}/status`,
      {
        method: 'PATCH',
        token: ownerToken,
        body: { isOpen: true },
      },
    );
    assert.equal(reopenBlocked.status, 403);

    // Suspended restaurant blocks profile & staff mutations by owner/manager, while GET stays readable
    assert.equal(
      (await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}`, { token: ownerToken })).status,
      200,
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}`, {
          method: 'PATCH',
          token: ownerToken,
          body: { city: 'Delhi' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await jsonRequest(baseUrl, `/api/restaurants/${restaurantId}/staff`, {
          method: 'POST',
          token: ownerToken,
          body: { userId: outsiderAuth.user.id, staffRole: 'ORDER_OPERATOR' },
        })
      ).status,
      403,
    );

    console.log('7. Testing concurrency invariants (Promise.all)...');
    // Reset API rate limiter so concurrency batch has full headroom
    await redis.del('rl:api:127.0.0.1', 'rl:api:::ffff:127.0.0.1');

    // 7a. Two simultaneous identical restaurant applications from the same owner -> [201, 409]
    const identicalPayload = {
      name: `Concurrent Identical ${suffix}`,
      addressLine: '100 Race Street',
      city: 'Pune',
      latitude: 18.5204,
      longitude: 73.8567,
    };
    const [dupA, dupB] = await Promise.all([
      jsonRequest(baseUrl, '/api/restaurants', {
        method: 'POST',
        token: outsiderAuth.tokens.accessToken,
        body: identicalPayload,
      }),
      jsonRequest(baseUrl, '/api/restaurants', {
        method: 'POST',
        token: outsiderAuth.tokens.accessToken,
        body: identicalPayload,
      }),
    ]);
    const dupStatuses = [dupA.status, dupB.status].sort((a, b) => a - b);
    assert.deepEqual(dupStatuses, [201, 409], 'Concurrent identical applications must allow only 1');
    const dupWinner = dupA.status === 201 ? dupA.data.data.restaurant : dupB.data.data.restaurant;
    createdRestaurantIds.push(dupWinner.id);

    // 7b. Two simultaneous applications with the same name/slug from different owners -> both 201, unique slugs
    const sharedName = `Shared Slug Bistro ${suffix}`;
    const [slugA, slugB] = await Promise.all([
      jsonRequest(baseUrl, '/api/restaurants', {
        method: 'POST',
        token: ownerToken,
        body: {
          name: sharedName,
          addressLine: '1 Alpha Road',
          city: 'Delhi',
          latitude: 28.6139,
          longitude: 77.209,
        },
      }),
      jsonRequest(baseUrl, '/api/restaurants', {
        method: 'POST',
        token: outsiderAuth.tokens.accessToken,
        body: {
          name: sharedName,
          addressLine: '2 Beta Road',
          city: 'Delhi',
          latitude: 28.614,
          longitude: 77.21,
        },
      }),
    ]);
    assert.equal(slugA.status, 201);
    assert.equal(slugB.status, 201);
    assert.notEqual(slugA.data.data.restaurant.slug, slugB.data.data.restaurant.slug);
    createdRestaurantIds.push(slugA.data.data.restaurant.id, slugB.data.data.restaurant.id);

    // 7c. Pending limit (5) under concurrency: outsider currently has 2 pending; add 2 more -> 4, then race 2 -> [201, 429]
    for (let i = 3; i <= 4; i += 1) {
      const r = await jsonRequest(baseUrl, '/api/restaurants', {
        method: 'POST',
        token: outsiderAuth.tokens.accessToken,
        body: {
          name: `Cap Fill ${i} ${suffix}`,
          addressLine: `${i}0 Cap Street`,
          city: 'Chennai',
          latitude: 13.0827,
          longitude: 80.2707,
        },
      });
      assert.equal(r.status, 201);
      createdRestaurantIds.push(r.data.data.restaurant.id);
    }
    const [capA, capB] = await Promise.all([
      jsonRequest(baseUrl, '/api/restaurants', {
        method: 'POST',
        token: outsiderAuth.tokens.accessToken,
        body: {
          name: `Cap Race A ${suffix}`,
          addressLine: '50 Cap Street',
          city: 'Chennai',
          latitude: 13.0827,
          longitude: 80.2707,
        },
      }),
      jsonRequest(baseUrl, '/api/restaurants', {
        method: 'POST',
        token: outsiderAuth.tokens.accessToken,
        body: {
          name: `Cap Race B ${suffix}`,
          addressLine: '60 Cap Street',
          city: 'Chennai',
          latitude: 13.0827,
          longitude: 80.2707,
        },
      }),
    ]);
    assert.deepEqual([capA.status, capB.status].sort((a, b) => a - b), [201, 429]);
    const capWinner = capA.status === 201 ? capA.data.data.restaurant : capB.data.data.restaurant;
    createdRestaurantIds.push(capWinner.id);

    // 7d. Two simultaneous staff assignments for same (restaurant, user) -> both 201, 1 DB row
    const [staffA, staffB] = await Promise.all([
      jsonRequest(baseUrl, `/api/restaurants/${restaurant2Id}/staff`, {
        method: 'POST',
        token: ownerToken,
        body: { userId: orderOpAuth.user.id, staffRole: 'ORDER_OPERATOR' },
      }),
      jsonRequest(baseUrl, `/api/restaurants/${restaurant2Id}/staff`, {
        method: 'POST',
        token: ownerToken,
        body: { userId: orderOpAuth.user.id, staffRole: 'ORDER_OPERATOR' },
      }),
    ]);
    assert.equal(staffA.status, 201);
    assert.equal(staffB.status, 201);
    const staffCount = await prisma.restaurantStaff.count({
      where: { restaurantId: restaurant2Id, userId: orderOpAuth.user.id },
    });
    assert.equal(staffCount, 1);

    // 7e. Concurrent admin APPROVE and REJECT on same PENDING_REVIEW restaurant -> [200, 409]
    const [verA, verB] = await Promise.all([
      jsonRequest(baseUrl, `/api/admin/restaurants/${dupWinner.id}/verify`, {
        method: 'PATCH',
        token: adminToken,
        body: { action: 'APPROVE' },
      }),
      jsonRequest(baseUrl, `/api/admin/restaurants/${dupWinner.id}/verify`, {
        method: 'PATCH',
        token: adminToken,
        body: { action: 'REJECT', rejectionReason: 'Concurrent rejection test' },
      }),
    ]);
    assert.deepEqual([verA.status, verB.status].sort((a, b) => a - b), [200, 409]);
    const finalDup = await prisma.restaurant.findUnique({ where: { id: dupWinner.id } });
    const outsiderHasOwnerRole = await prisma.userRole.findUnique({
      where: { userId_role: { userId: outsiderAuth.user.id, role: 'RESTAURANT_OWNER' } },
    });
    if (finalDup.verificationStatus === 'APPROVED') {
      assert.ok(outsiderHasOwnerRole, 'Approved restaurant owner must have RESTAURANT_OWNER role');
    } else {
      assert.equal(finalDup.verificationStatus, 'REJECTED');
      assert.equal(outsiderHasOwnerRole, null, 'Rejected restaurant must not grant RESTAURANT_OWNER');
    }

    console.log('SUCCESS: All Milestone 3 Stage 2 restaurant, verification, staff, and concurrency tests passed.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const rId of createdRestaurantIds) {
      await prisma.restaurant.delete({ where: { id: rId } }).catch(() => {});
    }
    for (const uId of createdUserIds) {
      const fams = await redis.smembers(`auth:user:sessions:${uId}`);
      if (fams.length > 0) await redis.del(...fams.map((f) => `auth:session:${f}`));
      await redis.del(`auth:user:sessions:${uId}`);
      await prisma.user.delete({ where: { id: uId } }).catch(() => {});
    }
    await redis.del('rl:auth:127.0.0.1', 'rl:api:127.0.0.1', 'rl:auth:::ffff:127.0.0.1', 'rl:api:::ffff:127.0.0.1');
    await releaseIsolatedStores(getRedisClient());
    await disconnectRedis();
    await disconnectMySQL();
  }
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
