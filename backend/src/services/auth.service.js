import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import {
  parseDurationToSeconds,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../utils/jwt.js';
import { hashPassword, verifyPassword } from '../utils/password.js';
import { env } from '../config/env.js';
import {
  createSession,
  listUserSessions,
  revokeAccessToken,
  revokeOtherUserSessions,
  revokeUserSession,
  rotateRefreshSession,
  updateSessionActiveRole,
} from './session.service.js';

const ROLE_DISPLAY_NAMES = {
  CUSTOMER: 'Customer',
  RIDER: 'Delivery Partner',
  RESTAURANT_OWNER: 'Restaurant Owner',
  ADMIN: 'Admin',
};

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

function formatUserResponse(user, activeRole) {
  const roles = user.roles.map((r) => r.role);
  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    fullName: user.fullName,
    isActive: user.isActive,
    roles,
    activeRole,
    activeRoleLabel: ROLE_DISPLAY_NAMES[activeRole] || activeRole,
    riderProfile: user.riderProfile
      ? {
          id: user.riderProfile.id,
          vehicleType: user.riderProfile.vehicleType,
          availability: user.riderProfile.availability,
          isVerified: user.riderProfile.isVerified,
          maxCapacity: user.riderProfile.maxCapacity,
        }
      : null,
  };
}

function chooseInitialActiveRole(roles, requestedRole) {
  if (requestedRole) {
    if (!roles.includes(requestedRole)) {
      throw new AppError(
        `You do not hold the requested role (${ROLE_DISPLAY_NAMES[requestedRole] || requestedRole}).`,
        403,
        'ROLE_NOT_ASSIGNED',
      );
    }
    return requestedRole;
  }

  if (roles.includes('CUSTOMER')) {
    return 'CUSTOMER';
  }
  return roles[0];
}

/**
 * Registers a new user (CUSTOMER or unverified RIDER only).
 */
export async function registerUser({
  email,
  phone,
  fullName,
  password,
  role,
  vehicleType,
  vehicleNumber,
  deviceInfo,
  ip,
}) {
  if (role !== 'CUSTOMER' && role !== 'RIDER') {
    throw new AppError(
      'Public registration is only permitted for Customer and Delivery Partner accounts.',
      403,
      'REGISTRATION_ROLE_FORBIDDEN',
    );
  }

  const prisma = requirePrisma();
  const passwordHash = await hashPassword(password);

  const createdUser = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        email,
        phone,
        fullName,
        passwordHash,
      },
    });

    await tx.userRole.create({
      data: {
        userId: user.id,
        role,
      },
    });

    if (role === 'RIDER') {
      await tx.riderProfile.create({
        data: {
          userId: user.id,
          vehicleType,
          vehicleNumber: vehicleNumber || null,
          availability: 'OFFLINE',
          isVerified: false,
        },
      });
    }

    return tx.user.findUnique({
      where: { id: user.id },
      select: {
        id: true,
        email: true,
        phone: true,
        fullName: true,
        isActive: true,
        roles: { select: { role: true } },
        riderProfile: {
          select: {
            id: true,
            vehicleType: true,
            availability: true,
            isVerified: true,
            maxCapacity: true,
          },
        },
      },
    });
  });

  const roles = createdUser.roles.map((r) => r.role);
  const refreshTtlSeconds = parseDurationToSeconds(env.jwtRefreshExpiresIn, 7 * 86400);

  // Create Redis device session & initial token family
  const placeholderFamily = 'pending';
  const tempRefresh = signRefreshToken({ userId: createdUser.id, familyId: placeholderFamily });
  const session = await createSession({
    userId: createdUser.id,
    initialJti: tempRefresh.jti,
    activeRole: role,
    ttlSeconds: refreshTtlSeconds,
    deviceInfo,
    ip,
  });

  // Re-sign refresh token bound to the actual familyId and store its jti atomically
  const refresh = signRefreshToken({ userId: createdUser.id, familyId: session.sessionId });
  await rotateRefreshSession({
    userId: createdUser.id,
    familyId: session.sessionId,
    presentedJti: tempRefresh.jti,
    newJti: refresh.jti,
    ttlSeconds: refreshTtlSeconds,
  });

  const access = signAccessToken({
    userId: createdUser.id,
    roles,
    activeRole: role,
    sessionId: session.sessionId,
  });

  return {
    user: formatUserResponse(createdUser, role),
    sessionId: session.sessionId,
    tokens: {
      accessToken: access.token,
      accessTokenExpiresIn: access.expiresInSeconds,
      refreshToken: refresh.token,
      refreshTokenExpiresIn: refresh.expiresInSeconds,
    },
  };
}

/**
 * Authenticates an existing user with email/phone + password and creates a device session.
 */
export async function loginUser({ email, phone, password, role, deviceInfo, ip }) {
  const prisma = requirePrisma();
  const where = email ? { email } : { phone };

  const user = await prisma.user.findUnique({
    where,
    select: {
      id: true,
      email: true,
      phone: true,
      fullName: true,
      passwordHash: true,
      isActive: true,
      roles: { select: { role: true } },
      riderProfile: {
        select: {
          id: true,
          vehicleType: true,
          availability: true,
          isVerified: true,
          maxCapacity: true,
        },
      },
    },
  });

  if (!user) {
    throw new AppError('Invalid credentials.', 401, 'INVALID_CREDENTIALS');
  }

  const passwordValid = await verifyPassword(user.passwordHash, password);
  if (!passwordValid) {
    throw new AppError('Invalid credentials.', 401, 'INVALID_CREDENTIALS');
  }

  if (!user.isActive) {
    throw new AppError('Account is inactive.', 403, 'ACCOUNT_INACTIVE');
  }

  const roles = user.roles.map((r) => r.role);
  if (roles.length === 0) {
    throw new AppError('No roles assigned to this account.', 403, 'NO_ROLES_ASSIGNED');
  }

  const activeRole = chooseInitialActiveRole(roles, role);
  return startUserSession({ user, activeRole, deviceInfo, ip });
}

/**
 * Starts a device session for a user whose identity and role the caller has already verified.
 */
export async function startUserSession({ user, activeRole, deviceInfo, ip }) {
  const roles = user.roles.map((r) => r.role);
  const refreshTtlSeconds = parseDurationToSeconds(env.jwtRefreshExpiresIn, 7 * 86400);

  const initRefresh = signRefreshToken({ userId: user.id, familyId: 'pending' });
  const session = await createSession({
    userId: user.id,
    initialJti: initRefresh.jti,
    activeRole,
    ttlSeconds: refreshTtlSeconds,
    deviceInfo,
    ip,
  });

  const refresh = signRefreshToken({ userId: user.id, familyId: session.sessionId });
  await rotateRefreshSession({
    userId: user.id,
    familyId: session.sessionId,
    presentedJti: initRefresh.jti,
    newJti: refresh.jti,
    ttlSeconds: refreshTtlSeconds,
  });

  const access = signAccessToken({
    userId: user.id,
    roles,
    activeRole,
    sessionId: session.sessionId,
  });

  return {
    user: formatUserResponse(user, activeRole),
    sessionId: session.sessionId,
    tokens: {
      accessToken: access.token,
      accessTokenExpiresIn: access.expiresInSeconds,
      refreshToken: refresh.token,
      refreshTokenExpiresIn: refresh.expiresInSeconds,
    },
  };
}

/**
 * Atomically rotates a refresh token and issues a new access + refresh pair.
 * Re-reads roles from MySQL so revoked/added roles take effect immediately.
 */
export async function refreshSession({ refreshToken, activeRoleHint }) {
  const payload = verifyRefreshToken(refreshToken);
  const prisma = requirePrisma();

  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: {
      id: true,
      email: true,
      phone: true,
      fullName: true,
      isActive: true,
      roles: { select: { role: true } },
      riderProfile: {
        select: {
          id: true,
          vehicleType: true,
          availability: true,
          isVerified: true,
          maxCapacity: true,
        },
      },
    },
  });

  if (!user || !user.isActive) {
    throw new AppError('Account is inactive or not found.', 401, 'ACCOUNT_INACTIVE');
  }

  const roles = user.roles.map((r) => r.role);
  if (roles.length === 0) {
    throw new AppError('No roles assigned to this account.', 403, 'NO_ROLES_ASSIGNED');
  }

  const nextRefresh = signRefreshToken({ userId: user.id, familyId: payload.fid });
  const refreshTtlSeconds = parseDurationToSeconds(env.jwtRefreshExpiresIn, 7 * 86400);

  const rotation = await rotateRefreshSession({
    userId: user.id,
    familyId: payload.fid,
    presentedJti: payload.jti,
    newJti: nextRefresh.jti,
    ttlSeconds: refreshTtlSeconds,
  });

  const preferredRole = rotation.activeRole || activeRoleHint || null;
  let activeRole = null;

  if (preferredRole && roles.includes(preferredRole)) {
    activeRole = preferredRole;
  } else if (roles.includes('CUSTOMER')) {
    activeRole = 'CUSTOMER';
    await updateSessionActiveRole(payload.fid, user.id, activeRole);
  } else {
    // Previous activeRole was revoked and user has no CUSTOMER fallback: terminate session.
    await revokeUserSession(user.id, payload.fid);
    throw new AppError(
      'Your active role was revoked and no Customer fallback role is available.',
      403,
      'ROLE_REVOKED',
    );
  }

  const access = signAccessToken({
    userId: user.id,
    roles,
    activeRole,
    sessionId: payload.fid,
  });

  return {
    user: formatUserResponse(user, activeRole),
    sessionId: payload.fid,
    tokens: {
      accessToken: access.token,
      accessTokenExpiresIn: access.expiresInSeconds,
      refreshToken: nextRefresh.token,
      refreshTokenExpiresIn: nextRefresh.expiresInSeconds,
    },
  };
}

/**
 * Logs out the current session and revokes the current access token JTI.
 */
export async function logoutCurrentSession({ userId, sessionId, tokenJti, tokenExp }) {
  await revokeUserSession(userId, sessionId);
  if (tokenJti && tokenExp) {
    const remainingSeconds = tokenExp - Math.floor(Date.now() / 1000);
    await revokeAccessToken(tokenJti, remainingSeconds);
  }
}

/**
 * Returns the authenticated user's profile and current role context.
 */
export async function getAuthenticatedProfile(userId, activeRole) {
  const prisma = requirePrisma();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      phone: true,
      fullName: true,
      isActive: true,
      roles: { select: { role: true } },
      riderProfile: {
        select: {
          id: true,
          vehicleType: true,
          availability: true,
          isVerified: true,
          maxCapacity: true,
        },
      },
    },
  });

  if (!user || !user.isActive) {
    throw new AppError('Account is inactive or not found.', 401, 'ACCOUNT_INACTIVE');
  }

  return formatUserResponse(user, activeRole);
}

/**
 * Switches the activeRole for an authenticated user after verifying actual
 * role ownership in MySQL. Never grants new roles.
 */
export async function switchUserRole({ userId, sessionId, targetRole }) {
  const prisma = requirePrisma();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      phone: true,
      fullName: true,
      isActive: true,
      roles: { select: { role: true } },
      riderProfile: {
        select: {
          id: true,
          vehicleType: true,
          availability: true,
          isVerified: true,
          maxCapacity: true,
        },
      },
    },
  });

  if (!user || !user.isActive) {
    throw new AppError('Account is inactive or not found.', 401, 'ACCOUNT_INACTIVE');
  }

  const ownedRoles = user.roles.map((r) => r.role);
  if (!ownedRoles.includes(targetRole)) {
    throw new AppError(
      `Role switch denied: account does not hold ${ROLE_DISPLAY_NAMES[targetRole] || targetRole}.`,
      403,
      'ROLE_NOT_ASSIGNED',
    );
  }

  await updateSessionActiveRole(sessionId, userId, targetRole);

  const access = signAccessToken({
    userId: user.id,
    roles: ownedRoles,
    activeRole: targetRole,
    sessionId,
  });

  return {
    user: formatUserResponse(user, targetRole),
    sessionId,
    tokens: {
      accessToken: access.token,
      accessTokenExpiresIn: access.expiresInSeconds,
    },
  };
}

export async function getSessionsForUser(userId, currentSessionId) {
  return listUserSessions(userId, currentSessionId);
}

export async function revokeSessionForUser(userId, targetSessionId, currentAuth) {
  const revoked = await revokeUserSession(userId, targetSessionId);
  if (!revoked) {
    throw new AppError('Session not found.', 404, 'SESSION_NOT_FOUND');
  }
  if (currentAuth && currentAuth.sessionId === targetSessionId) {
    const remainingSeconds = currentAuth.tokenExp - Math.floor(Date.now() / 1000);
    await revokeAccessToken(currentAuth.tokenJti, remainingSeconds);
  }
}

export async function revokeOtherSessionsForUser(userId, currentSessionId) {
  const revokedCount = await revokeOtherUserSessions(userId, currentSessionId);
  return { revokedCount };
}
