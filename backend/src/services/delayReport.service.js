import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { DELAY_REASON, assessDelay } from '../utils/deliveryDelay.js';
import { ORDER_STATUS, TERMINAL_ORDER_STATUSES } from '../utils/orderStateMachine.js';

const HOUR_MS = 60 * 60 * 1000;
// A report over more orders than this only covers the longest overdue, and says so.
const MAX_ORDERS = 1_000;

const PROGRESS_FIELDS = ['confirmedAt', 'preparingAt', 'readyAt', 'assignedAt', 'pickedUpAt', 'deliveredAt'];

/** Orders that are, or were, later than their first estimate. */
function lateOrders(prisma, { state, since, now }) {
  const { initialEstimatedDeliveryAt } = prisma.order.fields;
  if (state === 'DELIVERED') {
    return {
      status: ORDER_STATUS.DELIVERED,
      deliveredAt: { gte: since, gt: initialEstimatedDeliveryAt },
    };
  }
  return {
    status: { notIn: [ORDER_STATUS.PENDING_PAYMENT, ...TERMINAL_ORDER_STATUSES] },
    initialEstimatedDeliveryAt: { not: null },
    OR: [
      { initialEstimatedDeliveryAt: { lt: now } },
      { estimatedDeliveryAt: { gt: initialEstimatedDeliveryAt } },
    ],
  };
}

/**
 * GET /api/admin/delays: late orders with the step that ran over most, by the same rule as the
 * customer's support answer. It reads MySQL only. The expected arrival of an open order is the
 * stored estimate, or now if that has passed, and not the live one that tracking works out.
 */
export async function getDelayReport({ state, hours, reason = null, limit, now = new Date() }) {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  const since = new Date(now.getTime() - hours * HOUR_MS);
  const rows = await prisma.order.findMany({
    where: lateOrders(prisma, { state, since, now }),
    orderBy: [{ initialEstimatedDeliveryAt: 'asc' }, { id: 'asc' }],
    take: MAX_ORDERS + 1,
    select: {
      id: true,
      orderNumber: true,
      status: true,
      initialEstimatedDeliveryAt: true,
      estimatedDeliveryAt: true,
      ...Object.fromEntries(PROGRESS_FIELDS.map((field) => [field, true])),
      restaurant: { select: { id: true, name: true } },
      etaHistory: { where: { isInitial: true }, take: 1 },
    },
  });

  const late = rows
    .slice(0, MAX_ORDERS)
    .map((row) => {
      const expectedAt = row.estimatedDeliveryAt > now ? row.estimatedDeliveryAt : now;
      const delay = assessDelay({
        status: row.status,
        progress: row,
        eta: { isAvailable: true, estimatedDeliveryAt: expectedAt },
        firstEstimate: row.initialEstimatedDeliveryAt,
        plan: row.etaHistory[0],
        now,
      });
      return {
        orderId: row.id,
        orderNumber: row.orderNumber,
        status: row.status,
        restaurant: row.restaurant,
        firstEstimatedDeliveryAt: row.initialEstimatedDeliveryAt,
        expectedDeliveryAt: row.status === ORDER_STATUS.DELIVERED ? null : expectedAt,
        deliveredAt: row.deliveredAt,
        ...delay,
      };
    })
    // Less than a whole minute doesn't count, as in the support answer.
    .filter((order) => order.isLate)
    .sort((a, b) => b.minutesLate - a.minutesLate);

  const byReason = Object.fromEntries(Object.values(DELAY_REASON).map((name) => [name, 0]));
  for (const order of late) byReason[order.reason] += 1;
  const matching = reason ? late.filter((order) => order.reason === reason) : late;
  return {
    state,
    since: state === 'DELIVERED' ? since : null,
    totalLate: late.length,
    byReason,
    isTruncated: rows.length > MAX_ORDERS,
    orders: matching.slice(0, limit).map(({ isLate, ...order }) => order),
    generatedAt: now,
  };
}
