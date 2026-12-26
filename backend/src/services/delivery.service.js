import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { ORDER_STATUS } from '../utils/orderStateMachine.js';
import {
  closeAssignmentInTx,
  getAssignmentView,
  lockOrder,
  lockRider,
  runDispatchTransaction,
  transitionLockedOrderInTx,
} from './dispatch.service.js';
import { cancelOpenRoutingJobsInTx } from './eta.service.js';
import { publishOrderChange } from './trackingEvents.service.js';

/** The two steps a rider may take, and what each needs the order and assignment to be first. */
const RIDER_STEPS = {
  [ORDER_STATUS.PICKED_UP]: {
    orderStatus: ORDER_STATUS.RIDER_ASSIGNED,
    assignmentStatuses: ['ASSIGNED', 'EN_ROUTE_TO_PICKUP'],
    timestampField: 'pickedUpAt',
    reason: 'Order picked up by delivery partner',
  },
  [ORDER_STATUS.DELIVERED]: {
    orderStatus: ORDER_STATUS.PICKED_UP,
    assignmentStatuses: ['PICKED_UP', 'OUT_FOR_DELIVERY'],
    timestampField: 'deliveredAt',
    reason: 'Order delivered',
  },
};

async function findRiderId(userId) {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  const rider = await prisma.riderProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!rider) {
    throw new AppError('Rider not found.', 404, 'RIDER_NOT_FOUND');
  }
  return rider.id;
}

/**
 * Moves an order to PICKED_UP or DELIVERED for the rider it is assigned to. Lock order:
 * order, rider, assignment, as in dispatch.service.js.
 *
 * Availability and verification are not checked, so a rider who went offline or was suspended
 * can still finish a delivery. Repeating a completed step changes nothing and returns the same
 * result, so a rider app can safely retry after a lost response.
 */
export async function updateDeliveryStatus({ orderId, userId, targetStatus }) {
  const riderId = await findRiderId(userId);
  const step = RIDER_STEPS[targetStatus];

  const result = await runDispatchTransaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    await lockRider(tx, riderId);
    const assignment = await tx.deliveryAssignment.findFirst({
      where: { orderId, riderProfileId: riderId },
      orderBy: { assignedAt: 'desc' },
    });
    // Same answer for an unknown order and another rider's order, so IDs can't be probed.
    if (!order || !assignment) {
      throw new AppError('You have no delivery for this order.', 404, 'DELIVERY_NOT_FOUND');
    }
    if (assignment.status === targetStatus && order.status === targetStatus) {
      return { assignmentId: assignment.id, alreadyApplied: true };
    }
    if (assignment.activeOrderKey === null) {
      throw new AppError('This delivery is no longer active.', 409, 'ASSIGNMENT_NOT_ACTIVE');
    }
    if (
      order.status !== step.orderStatus ||
      !step.assignmentStatuses.includes(assignment.status)
    ) {
      throw new AppError(
        `Order in ${order.status} status cannot be marked ${targetStatus}.`,
        409,
        'INVALID_ORDER_TRANSITION',
      );
    }

    const now = new Date();
    const change = { status: targetStatus, [step.timestampField]: now };
    if (targetStatus === ORDER_STATUS.DELIVERED) {
      await closeAssignmentInTx(tx, assignment, change);
    } else {
      const updated = await tx.deliveryAssignment.updateMany({
        where: { id: assignment.id, status: assignment.status, activeOrderKey: orderId },
        data: change,
      });
      if (updated.count !== 1) {
        throw new AppError('This delivery is no longer active.', 409, 'ASSIGNMENT_NOT_ACTIVE');
      }
    }

    await transitionLockedOrderInTx(tx, order, targetStatus, {
      data: { [step.timestampField]: now },
      history: {
        actorUserId: userId,
        actorRole: 'RIDER',
        reason: step.reason,
        metadataJson: { riderProfileId: riderId, assignmentId: assignment.id },
      },
    });
    if (targetStatus === ORDER_STATUS.DELIVERED) {
      await cancelOpenRoutingJobsInTx(tx, { orderId, reason: 'Order became DELIVERED.', now });
    }
    return { assignmentId: assignment.id, alreadyApplied: false };
  });

  if (!result.alreadyApplied) {
    void publishOrderChange(orderId);
  }
  return {
    alreadyApplied: result.alreadyApplied,
    ...(await getAssignmentView(result.assignmentId)),
  };
}
