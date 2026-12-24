import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';

/**
 * Enforces restaurant-scoped ownership, staff role permissions, and explicit ADMIN access.
 *
 * Access resolution order:
 * 1. Explicit ADMIN bypass (when `allowAdmin` is true and `req.auth.activeRole === 'ADMIN'`).
 * 2. Restaurant owner (`restaurant.ownerId === req.auth.userId` with `RESTAURANT_OWNER` activeRole).
 * 3. Active `RestaurantStaff` assignment for `(restaurantId, req.auth.userId)` matching `allowedStaffRoles`.
 */
export function requireRestaurantAccess({
  paramName = 'id',
  allowedStaffRoles = [],
  allowOwner = true,
  allowAdmin = true,
  blockSuspendedForNonAdmin = false,
} = {}) {
  return async (req, res, next) => {
    if (!req.auth) {
      return next(new AppError('Authentication required.', 401, 'UNAUTHORIZED'));
    }

    const prisma = getPrismaClient();
    if (!prisma) {
      return next(new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE'));
    }

    const restaurantId = req.params[paramName];
    const restaurant = await prisma.restaurant.findUnique({
      where: { id: restaurantId },
    });

    if (!restaurant) {
      return next(new AppError('Restaurant not found.', 404, 'RESTAURANT_NOT_FOUND'));
    }

    if (allowAdmin && req.auth.activeRole === 'ADMIN') {
      req.restaurant = restaurant;
      req.restaurantAccess = { type: 'ADMIN', staffRole: null };
      return next();
    }

    const enforceNotSuspended = () => {
      if (blockSuspendedForNonAdmin && restaurant.verificationStatus === 'SUSPENDED') {
        return next(
          new AppError(
            'This restaurant is suspended and cannot be modified.',
            403,
            'RESTAURANT_SUSPENDED',
          ),
        );
      }
      return next();
    };

    if (
      allowOwner &&
      req.auth.activeRole === 'RESTAURANT_OWNER' &&
      restaurant.ownerId === req.auth.userId
    ) {
      req.restaurant = restaurant;
      req.restaurantAccess = { type: 'OWNER', staffRole: null };
      return enforceNotSuspended();
    }

    if (allowedStaffRoles.length > 0) {
      const staff = await prisma.restaurantStaff.findUnique({
        where: {
          restaurantId_userId: {
            restaurantId: restaurant.id,
            userId: req.auth.userId,
          },
        },
      });

      if (staff && staff.isActive && allowedStaffRoles.includes(staff.staffRole)) {
        req.restaurant = restaurant;
        req.restaurantAccess = { type: 'STAFF', staffRole: staff.staffRole };
        return enforceNotSuspended();
      }
    }

    return next(
      new AppError(
        'You do not have permission to access or manage this restaurant.',
        403,
        'RESTAURANT_ACCESS_DENIED',
      ),
    );
  };
}
