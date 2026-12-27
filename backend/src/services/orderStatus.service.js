import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { ORDER_STATUS } from '../utils/orderStateMachine.js';
import { updateDeliveryStatus } from './delivery.service.js';
import { getOrderById, resolveRestaurantActorAccess } from './order.service.js';
import {
  acceptRestaurantOrder,
  readyRestaurantOrder,
  rejectRestaurantOrder,
} from './restaurantOrder.service.js';

/** Statuses a restaurant (or an admin, as on the restaurant endpoints) may set. */
const RESTAURANT_STEPS = {
  [ORDER_STATUS.PREPARING]: acceptRestaurantOrder,
  [ORDER_STATUS.READY_FOR_PICKUP]: readyRestaurantOrder,
  [ORDER_STATUS.CANCELLED]: rejectRestaurantOrder,
};
const RIDER_STATUSES = new Set([ORDER_STATUS.PICKED_UP, ORDER_STATUS.DELIVERED]);

/** Same access rules as /api/restaurants/:id/orders. Returns the order's restaurant ID. */
async function authorizeRestaurantStep({ orderId, auth }) {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { restaurantId: true, restaurant: { select: { verificationStatus: true } } },
  });
  if (!order) {
    throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }
  if (auth.activeRole !== 'ADMIN') {
    if (!(await resolveRestaurantActorAccess(prisma, order.restaurantId, auth))) {
      throw new AppError('You do not have permission to update this order.', 403, 'FORBIDDEN');
    }
    if (order.restaurant.verificationStatus === 'SUSPENDED') {
      throw new AppError(
        'This restaurant is suspended and cannot be modified.',
        403,
        'RESTAURANT_SUSPENDED',
      );
    }
  }
  return order.restaurantId;
}

async function applyRestaurantStep({ orderId, auth, targetStatus, reason }) {
  const restaurantId = await authorizeRestaurantStep({ orderId, auth });
  try {
    const result = await RESTAURANT_STEPS[targetStatus]({ restaurantId, orderId, auth, reason });
    return { alreadyApplied: false, ...result };
  } catch (err) {
    if (!['INVALID_ORDER_TRANSITION', 'ORDER_ALREADY_TERMINAL'].includes(err?.code)) {
      throw err;
    }
    // The locked transaction refused and changed nothing. If the order is already where the
    // caller wants it, this is a retry. A cancellation by someone else is not.
    const { order } = await getOrderById({ orderId, auth });
    const isRepeat =
      order.status === targetStatus &&
      (targetStatus !== ORDER_STATUS.CANCELLED || order.cancelledByRole === auth.activeRole);
    if (!isRepeat) {
      throw err;
    }
    return { alreadyApplied: true, order };
  }
}

/**
 * POST /api/orders/:id/status. Only picks the existing operation for the caller's active role:
 * locking, legal transitions, history, refunds and dispatch all stay in those operations.
 */
export async function updateOrderStatus({ orderId, auth, targetStatus, reason }) {
  if (auth.activeRole === 'RIDER' && RIDER_STATUSES.has(targetStatus)) {
    return updateDeliveryStatus({ orderId, userId: auth.userId, targetStatus });
  }
  if (
    ['RESTAURANT_OWNER', 'ADMIN'].includes(auth.activeRole) &&
    Object.hasOwn(RESTAURANT_STEPS, targetStatus)
  ) {
    return applyRestaurantStep({ orderId, auth, targetStatus, reason });
  }
  throw new AppError(`Your role cannot set an order to ${targetStatus}.`, 403, 'FORBIDDEN');
}
