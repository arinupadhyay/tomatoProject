import { AppError } from '../utils/AppError.js';

/**
 * Role-based access control (RBAC) middleware.
 * Checks the user's current activeRole (never grants extra permissions).
 */
export function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.auth) {
      return next(new AppError('Authentication required.', 401, 'UNAUTHORIZED'));
    }

    if (!allowedRoles.includes(req.auth.activeRole)) {
      return next(new AppError('Insufficient role permissions for this action.', 403, 'FORBIDDEN'));
    }

    return next();
  };
}

/**
 * Resource-ownership authorization middleware.
 *
 * `resolveOwnerId(req)` may return a string userId (or array of allowed owner userIds)
 * or null/undefined if the resource does not exist (returns 404).
 * Authorized ADMIN activeRole bypasses ownership only when `allowAdminBypass` is true.
 */
export function requireOwnership(resolveOwnerId, { allowAdminBypass = true } = {}) {
  return async (req, res, next) => {
    if (!req.auth) {
      return next(new AppError('Authentication required.', 401, 'UNAUTHORIZED'));
    }

    if (allowAdminBypass && req.auth.activeRole === 'ADMIN') {
      return next();
    }

    const ownerIdOrIds = await resolveOwnerId(req);
    if (!ownerIdOrIds) {
      return next(new AppError('Resource not found.', 404, 'NOT_FOUND'));
    }

    const allowedIds = Array.isArray(ownerIdOrIds) ? ownerIdOrIds : [ownerIdOrIds];
    if (!allowedIds.includes(req.auth.userId)) {
      return next(new AppError('You do not have permission to access this resource.', 403, 'FORBIDDEN'));
    }

    return next();
  };
}
