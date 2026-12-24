import { getPrismaClient } from '../config/mysql.js';
import { isAccessTokenRevoked, isSessionActive } from '../services/session.service.js';
import { AppError } from '../utils/AppError.js';
import { verifyAccessToken } from '../utils/jwt.js';

/**
 * Verifies the Bearer JWT access token, confirms the token and session have not
 * been revoked, and verifies the user account is still active.
 */
export async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next(new AppError('Authentication required.', 401, 'UNAUTHORIZED'));
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    return next(new AppError('Authentication required.', 401, 'UNAUTHORIZED'));
  }

  const payload = verifyAccessToken(token);

  if (await isAccessTokenRevoked(payload.jti)) {
    return next(new AppError('Authentication token has been revoked.', 401, 'TOKEN_REVOKED'));
  }

  if (!(await isSessionActive(payload.sid, payload.sub))) {
    return next(new AppError('Session has been revoked or expired.', 401, 'SESSION_REVOKED'));
  }

  const prisma = getPrismaClient();
  if (!prisma) {
    return next(new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE'));
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.sub },
    select: {
      id: true,
      isActive: true,
      roles: { select: { role: true } },
    },
  });

  if (!user || !user.isActive) {
    return next(new AppError('Account is inactive or not found.', 401, 'ACCOUNT_INACTIVE'));
  }

  const currentRoles = user.roles.map((r) => r.role);
  if (!currentRoles.includes(payload.activeRole)) {
    return next(new AppError('Active role is no longer assigned to this account.', 403, 'ROLE_REVOKED'));
  }

  req.auth = {
    userId: user.id,
    roles: currentRoles,
    activeRole: payload.activeRole,
    sessionId: payload.sid,
    tokenJti: payload.jti,
    tokenExp: payload.exp,
  };

  return next();
}
