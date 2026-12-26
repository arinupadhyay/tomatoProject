import { getPrismaClient } from '../config/mysql.js';
import { RELEASE_TX_OPTIONS, releaseDispatchInTx } from './dispatch.service.js';
import { wakeDispatchWorker } from './dispatchWorker.service.js';
import {
  cancelOpenRoutingJobsInTx,
  syncOrderEtaAfterTransitionInTx,
} from './eta.service.js';
import {
  formatOrder,
  formatRefundRequestSummary,
} from './order.service.js';
import { publishOrderChange } from './trackingEvents.service.js';
import { AppError } from '../utils/AppError.js';
import { decimalToPaise, paiseToDecimalString } from '../utils/money.js';
import {
  ORDER_STATUS,
  assertOrderTransition,
  evaluateCancellationPolicy,
} from '../utils/orderStateMachine.js';

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

export async function listRestaurantOrders({ restaurantId, page = 1, limit = 20, status }) {
  const prisma = requirePrisma();
  const where = { restaurantId };
  if (status) {
    where.status = status;
  }

  const skip = (page - 1) * limit;
  const [total, orders] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      include: {
        restaurant: { select: { id: true, name: true, slug: true, city: true } },
        items: true,
        payments: { orderBy: { createdAt: 'desc' } },
      },
    }),
  ]);

  return {
    orders: orders.map(formatOrder),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

async function transitionRestaurantOrder({
  restaurantId,
  orderId,
  targetStatus,
  auth,
  reason,
  timestampField,
}) {
  const prisma = requirePrisma();
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw`
      SELECT id, restaurantId, status, version
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `;

    const locked = rows[0];
    if (!locked || locked.restaurantId !== restaurantId) {
      throw new AppError('Order not found for this restaurant.', 404, 'ORDER_NOT_FOUND');
    }

    assertOrderTransition(locked.status, targetStatus);

    const updateData = {
      status: targetStatus,
      version: { increment: 1 },
    };
    if (timestampField) {
      updateData[timestampField] = now;
    }

    const updated = await tx.order.updateMany({
      where: {
        id: orderId,
        restaurantId,
        version: locked.version,
        status: locked.status,
      },
      data: updateData,
    });

    if (updated.count !== 1) {
      throw new AppError('Order state changed concurrently; please retry.', 409, 'ORDER_CONFLICT');
    }

    await tx.orderStatusHistory.create({
      data: {
        orderId,
        fromStatus: locked.status,
        toStatus: targetStatus,
        actorUserId: auth.userId,
        actorRole: auth.activeRole,
        reason,
      },
    });

    await syncOrderEtaAfterTransitionInTx(tx, { orderId });

    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { id: true, name: true, slug: true, city: true } },
        items: true,
        payments: { orderBy: { createdAt: 'desc' } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });

    return { order: formatOrder(order) };
  });

  void publishOrderChange(orderId);
  return result;
}

export async function acceptRestaurantOrder({ restaurantId, orderId, auth }) {
  return transitionRestaurantOrder({
    restaurantId,
    orderId,
    targetStatus: ORDER_STATUS.PREPARING,
    auth,
    reason: 'Order accepted by restaurant',
    timestampField: 'preparingAt',
  });
}

export async function prepareRestaurantOrder({ restaurantId, orderId, auth }) {
  return transitionRestaurantOrder({
    restaurantId,
    orderId,
    targetStatus: ORDER_STATUS.PREPARING,
    auth,
    reason: 'Order preparation started',
    timestampField: 'preparingAt',
  });
}

export async function readyRestaurantOrder({ restaurantId, orderId, auth }) {
  const result = await transitionRestaurantOrder({
    restaurantId,
    orderId,
    targetStatus: ORDER_STATUS.READY_FOR_PICKUP,
    auth,
    reason: 'Order ready for pickup',
    timestampField: 'readyAt',
  });
  // The committed READY_FOR_PICKUP status is what triggers dispatch, so it can't be lost.
  // Waking the worker only makes it start now rather than at its next poll.
  wakeDispatchWorker();
  return result;
}

export async function rejectRestaurantOrder({ restaurantId, orderId, auth, reason }) {
  const prisma = requirePrisma();
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const orderRows = await tx.$queryRaw`
      SELECT id, restaurantId, status, totalAmount, version
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `;

    const lockedOrder = orderRows[0];
    if (!lockedOrder || lockedOrder.restaurantId !== restaurantId) {
      throw new AppError('Order not found for this restaurant.', 404, 'ORDER_NOT_FOUND');
    }

    const paymentRows = await tx.$queryRaw`
      SELECT id, status, method, amount, refundedAmount
      FROM payments
      WHERE orderId = ${orderId}
      ORDER BY createdAt DESC
      LIMIT 1
      FOR UPDATE
    `;
    const lockedPayment = paymentRows[0] || null;

    const totalAmountPaise = decimalToPaise(lockedOrder.totalAmount, 'totalAmount');
    const capturedPaise = lockedPayment ? decimalToPaise(lockedPayment.amount, 'payment.amount') : 0;
    const alreadyRefundedPaise = lockedPayment
      ? decimalToPaise(lockedPayment.refundedAmount, 'payment.refundedAmount')
      : 0;

    const policy = evaluateCancellationPolicy({
      orderStatus: lockedOrder.status,
      totalAmountPaise,
      actorType: 'RESTAURANT',
      targetStatus: ORDER_STATUS.CANCELLED,
      paymentMethod: lockedPayment?.method ?? null,
      paymentStatus: lockedPayment?.status ?? null,
      capturedPaise,
      alreadyRefundedPaise,
    });

    assertOrderTransition(lockedOrder.status, policy.targetStatus);

    const updated = await tx.order.updateMany({
      where: {
        id: orderId,
        restaurantId,
        version: lockedOrder.version,
        status: lockedOrder.status,
      },
      data: {
        status: policy.targetStatus,
        cancelledAt: now,
        cancelledByUserId: auth.userId,
        cancelledByRole: auth.activeRole,
        cancellationReason: reason,
        cancellationFee: '0.00',
        version: { increment: 1 },
      },
    });

    if (updated.count !== 1) {
      throw new AppError('Order state changed concurrently; please retry.', 409, 'ORDER_CONFLICT');
    }

    await tx.orderStatusHistory.create({
      data: {
        orderId,
        fromStatus: lockedOrder.status,
        toStatus: policy.targetStatus,
        actorUserId: auth.userId,
        actorRole: auth.activeRole,
        reason,
        metadataJson: {
          cancellationFeePaise: 0,
          refundPaise: policy.refundPaise,
          refundType: policy.refundType,
        },
      },
    });

    await releaseDispatchInTx(tx, {
      orderId,
      targetStatus: policy.targetStatus,
      reason,
      now,
    });

    await cancelOpenRoutingJobsInTx(tx, {
      orderId,
      reason: `Order became ${policy.targetStatus}.`,
      now,
    });

    let refundRequest = null;
    if (policy.refundType !== null && policy.refundPaise > 0 && lockedPayment) {
      refundRequest = await tx.refundRequest.create({
        data: {
          orderId,
          paymentId: lockedPayment.id,
          type: policy.refundType,
          idempotencyKey: `cancel:${orderId}:${lockedPayment.id}:${policy.refundType}`,
          amount: paiseToDecimalString(policy.refundPaise),
          reason,
          status: 'PENDING',
        },
      });
    }

    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { id: true, name: true, slug: true, city: true } },
        items: true,
        payments: { orderBy: { createdAt: 'desc' } },
        refundRequests: { orderBy: { createdAt: 'desc' } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });

    return {
      order: formatOrder(order),
      refundRequest: formatRefundRequestSummary(refundRequest),
    };
  }, RELEASE_TX_OPTIONS);

  void publishOrderChange(orderId);
  return result;
}
