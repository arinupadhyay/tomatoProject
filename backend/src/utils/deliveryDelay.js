import { ORDER_STATUS, isTerminalOrderStatus } from './orderStateMachine.js';

/** Where an order lost the most time, for customers and for operations. */
export const DELAY_REASON = Object.freeze({
  RESTAURANT_ACCEPTANCE: 'RESTAURANT_ACCEPTANCE', // the restaurant was slow to accept it
  FOOD_PREPARATION: 'FOOD_PREPARATION',
  RIDER_SEARCH: 'RIDER_SEARCH', // no rider took it in time
  RIDER_PICKUP: 'RIDER_PICKUP', // the rider was slow to collect it
  RIDER_TRAVEL: 'RIDER_TRAVEL', // the trip to the customer
  UNKNOWN: 'UNKNOWN', // late, but no recorded step explains it
});

const MIN_OVERRUN_SECONDS = 60;
const minutesBetween = (from, to) => Math.floor((new Date(to) - new Date(from)) / 60_000);

/** Compares each step's recorded duration with the plan behind the first estimate. */
function findLongestOverrun({ progress, plan, arrivalAt, now }) {
  if (!plan) {
    return null;
  }
  const { confirmedAt, preparingAt, readyAt, assignedAt, pickedUpAt } = progress;
  // [reason, start, end, planned seconds]. A step without an end is still going on.
  const steps = [
    [DELAY_REASON.RESTAURANT_ACCEPTANCE, confirmedAt, preparingAt, 0],
    [DELAY_REASON.FOOD_PREPARATION, preparingAt, readyAt, plan.remainingPrepSeconds],
    [DELAY_REASON.RIDER_SEARCH, readyAt, assignedAt, plan.dispatchAllowanceSeconds],
    [
      DELAY_REASON.RIDER_PICKUP,
      assignedAt,
      pickedUpAt,
      plan.riderToRestaurantSeconds + plan.pickupBufferSeconds,
    ],
    [DELAY_REASON.RIDER_TRAVEL, pickedUpAt, arrivalAt, plan.restaurantToCustomerSeconds],
  ];
  let longest = null;
  for (const [reason, start, end, plannedSeconds] of steps) {
    if (!start) continue;
    const overrunSeconds = (new Date(end ?? now) - new Date(start)) / 1000 - plannedSeconds;
    if (overrunSeconds >= MIN_OVERRUN_SECONDS && overrunSeconds > (longest?.overrunSeconds ?? 0)) {
      longest = { reason, overrunSeconds };
    }
  }
  return longest;
}

/**
 * Says whether an order is late against its first estimate and, if so, which step ran over most.
 * Everything comes from recorded times, so nothing is guessed. Returns null when there is nothing
 * to compare: an unpaid or cancelled order, or one without a first estimate.
 */
export function assessDelay({ status, progress, eta, firstEstimate, plan = null, now }) {
  const isDelivered = status === ORDER_STATUS.DELIVERED;
  if (
    !firstEstimate ||
    status === ORDER_STATUS.PENDING_PAYMENT ||
    (isTerminalOrderStatus(status) && !(isDelivered && progress.deliveredAt))
  ) {
    return null;
  }
  const expectedAt = eta.isAvailable ? eta.estimatedDeliveryAt : null;
  const arrivalAt = isDelivered ? progress.deliveredAt : expectedAt;
  const minutesLate = Math.max(0, minutesBetween(firstEstimate, arrivalAt ?? now));
  const isLate = arrivalAt ? minutesLate > 0 : now > firstEstimate;
  const overrun = isLate ? findLongestOverrun({ progress, plan, arrivalAt, now }) : null;
  return {
    isLate,
    minutesLate,
    reason: isLate ? (overrun?.reason ?? DELAY_REASON.UNKNOWN) : null,
    overrunMinutes: overrun && Math.floor(overrun.overrunSeconds / 60),
  };
}
