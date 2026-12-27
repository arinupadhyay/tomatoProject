import { getPrismaClient } from '../config/mysql.js';
import { AppError } from '../utils/AppError.js';
import { DELAY_REASON, assessDelay } from '../utils/deliveryDelay.js';
import { computeDistanceMeters } from '../utils/orderPricing.js';
import {
  ORDER_STATUS,
  TERMINAL_ORDER_STATUSES,
  isTerminalOrderStatus,
} from '../utils/orderStateMachine.js';
import { SUPPORT_INTENT } from '../utils/supportIntent.js';
import { DEFAULT_RESTAURANT_TIMEZONE } from './discovery.service.js';
import { ETA_REASON } from './liveEta.service.js';
import { getOrderById, listOrders } from './order.service.js';
import { LOCATION_STATUS, getTracking } from './tracking.service.js';

/**
 * Turns verified order data into the only sentences a support answer may state as fact.
 * Read-only: orders, payments and tracking come from the same services as the customer's own
 * order screens, which also decide who may see an order.
 */

const RECENT_ORDERS = 5;
const MAX_LOAD_ATTEMPTS = 3;
// cancelOrder's validator stores this when the customer gave no reason.
const PLACEHOLDER_REASON = 'Cancellation requested';

export async function loadOrderContext({ orderId, auth, now = new Date() }) {
  for (let attempt = 1; attempt <= MAX_LOAD_ATTEMPTS; attempt += 1) {
    // First, because it refuses anyone who doesn't own the order before anything else is read.
    const { order } = await getOrderById({ orderId, auth });
    const tracking = await getTracking({ orderId, auth });
    // Read separately, so an order that moved on in between would contradict itself.
    if (order.status === tracking.status) {
      const { initialEstimatedDeliveryAt: firstEstimate, etaHistory } =
        await getPrismaClient().order.findFirstOrThrow({
          where: { id: orderId, customerId: auth.userId },
          select: {
            initialEstimatedDeliveryAt: true,
            // How long each step was expected to take when the first estimate was made.
            etaHistory: {
              where: { isInitial: true },
              take: 1,
              select: {
                remainingPrepSeconds: true,
                dispatchAllowanceSeconds: true,
                riderToRestaurantSeconds: true,
                pickupBufferSeconds: true,
                restaurantToCustomerSeconds: true,
              },
            },
          },
        });
      const { status, progress, eta } = tracking;
      const [plan] = etaHistory;
      const delay = assessDelay({ status, progress, eta, firstEstimate, plan, now });
      return { order, tracking, firstEstimate, delay, now };
    }
  }
  throw new AppError(
    'Your order is being updated right now. Please try again.',
    503,
    'SUPPORT_DATA_UNAVAILABLE',
  );
}

const LIVE_INTENTS = new Set([
  SUPPORT_INTENT.ORDER_STATUS,
  SUPPORT_INTENT.RIDER_LOCATION,
  SUPPORT_INTENT.DELIVERY_DELAY,
  SUPPORT_INTENT.ETA,
  SUPPORT_INTENT.RESTAURANT_STATUS,
]);

/**
 * The order a question without an order ID can only be about: the customer's one unfinished order,
 * if they ask how an order is going. Otherwise null, and they are asked to choose.
 */
export async function findMeantOrderId({ intent, auth }) {
  if (!LIVE_INTENTS.has(intent)) {
    return null;
  }
  const open = await getPrismaClient().order.findMany({
    where: { customerId: auth.userId, status: { notIn: [...TERMINAL_ORDER_STATUSES] } },
    select: { id: true },
    take: 2,
  });
  return open.length === 1 ? open[0].id : null;
}

export async function loadRecentOrders({ auth }) {
  const { orders } = await listOrders({ auth, limit: RECENT_ORDERS });
  return orders.map((order) => ({
    orderId: order.id,
    orderNumber: order.orderNumber,
    restaurantName: order.restaurant.name,
    status: order.status,
    placedAt: order.placedAt,
  }));
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const timeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: DEFAULT_RESTAURANT_TIMEZONE,
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const formatTime = (value) => `${timeFormat.format(new Date(value))} IST`;
const at = (value) => (value ? ` at ${formatTime(value)}` : '');
const plural = (count, unit) => `${count} ${unit}${count === 1 ? '' : 's'}`;
const formatAge = (seconds) => {
  if (seconds < 60) return plural(seconds, 'second');
  if (seconds < 3600) return plural(Math.floor(seconds / 60), 'minute');
  return plural(Math.floor(seconds / 3600), 'hour');
};
const formatDistance = (meters) =>
  meters < 1000 ? `${Math.round(meters)} metres` : `${(meters / 1000).toFixed(1)} km`;
const sentences = (...parts) => parts.filter(Boolean).join(' ');

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

function statusStatement({ order, tracking }) {
  const { progress } = tracking;
  const name = tracking.rider?.firstName;
  const rider = name ? `Your rider, ${name},` : 'A rider';
  const text = {
    PENDING_PAYMENT: 'is waiting for its payment to be confirmed, so it is not confirmed yet.',
    CONFIRMED: `is confirmed. ${order.restaurant.name} has not accepted it yet.`,
    PREPARING: `is being prepared by ${order.restaurant.name}.`,
    READY_FOR_PICKUP: 'is ready at the restaurant. No rider is assigned yet.',
    SEARCHING_RIDER: 'is ready at the restaurant and we are looking for a rider.',
    RIDER_ASSIGNED: `has a rider assigned. ${rider} has not picked it up yet.`,
    PICKED_UP: `has been picked up. ${rider} collected it${at(progress.pickedUpAt)}.`,
    OUT_FOR_DELIVERY: `is out for delivery. ${rider} collected it${at(progress.pickedUpAt)}.`,
    DELIVERED: `was delivered${at(order.deliveredAt)}.`,
    CANCELLED: `was cancelled${at(order.cancelledAt)}.`,
    FAILED: `could not be completed and was closed${at(order.cancelledAt)}.`,
  }[order.status];
  return `Order ${order.orderNumber} ${text}`;
}

function locationStatement({ order, tracking }) {
  const unavailable = 'Live location is currently unavailable';
  const { location, locationStatus, rider } = tracking;
  switch (locationStatus) {
    case LOCATION_STATUS.FRESH: {
      const toRestaurant = order.status === ORDER_STATUS.RIDER_ASSIGNED;
      const target = toRestaurant ? tracking.restaurant : tracking.destination;
      const distance = computeDistanceMeters(
        location.latitude,
        location.longitude,
        target.latitude,
        target.longitude,
      );
      return sentences(
        `${rider.firstName}'s location was last updated ${formatAge(location.ageSeconds)} ago.`,
        `That position is ${formatDistance(distance)} in a straight line from`,
        toRestaurant ? 'the restaurant.' : 'your delivery address.',
      );
    }
    case LOCATION_STATUS.STALE:
      return `${unavailable}. The rider's last update was ${formatAge(location.ageSeconds)} ago, which is too old to show where they are now.`;
    case LOCATION_STATUS.UNKNOWN:
      return `${unavailable}. We have not received a position from the rider.`;
    case LOCATION_STATUS.UNAVAILABLE:
      return `${unavailable} because the location service can't be reached.`;
    default:
      return isTerminalOrderStatus(order.status)
        ? `${unavailable} because this order is closed.`
        : `${unavailable} because no rider is on this order at the moment.`;
  }
}

const ETA_REASON_TEXT = {
  [ETA_REASON.ORDER_NOT_CONFIRMED]: 'the order is not confirmed yet',
  [ETA_REASON.ROUTE_UNAVAILABLE]: 'the delivery route has not been calculated',
  [ETA_REASON.RIDER_LOCATION_MISSING]: 'we have not received a position from the rider',
  [ETA_REASON.RIDER_LOCATION_STALE]: "the rider's last position is too old",
  [ETA_REASON.LIVE_DATA_UNAVAILABLE]: "live delivery data can't be reached",
  [ETA_REASON.ROUTING_UNAVAILABLE]: 'the route could not be calculated',
  [ETA_REASON.CALCULATING]: 'it is still being calculated',
};

function etaStatement({ order, tracking }) {
  const { eta } = tracking;
  if (isTerminalOrderStatus(order.status)) {
    return 'This order is closed, so it has no arrival time.';
  }
  if (!eta.isAvailable) {
    const reason = ETA_REASON_TEXT[eta.reason];
    return `A reliable arrival time is currently unavailable${reason ? ` because ${reason}` : ''}.`;
  }
  return sentences(
    eta.remainingMinutes > 0
      ? `The estimated arrival is ${formatTime(eta.estimatedDeliveryAt)}, about ${plural(eta.remainingMinutes, 'minute')} from now.`
      : `The estimated arrival time was ${formatTime(eta.estimatedDeliveryAt)}, which has just passed.`,
    eta.isApproximate ? 'This is an approximate estimate and can change.' : 'This can change.',
  );
}

const DELAY_REASON_TEXT = {
  [DELAY_REASON.RESTAURANT_ACCEPTANCE]: 'waiting for the restaurant to accept it',
  [DELAY_REASON.FOOD_PREPARATION]: 'preparing the food',
  [DELAY_REASON.RIDER_SEARCH]: 'finding a rider',
  [DELAY_REASON.RIDER_PICKUP]: 'collecting it from the restaurant',
  [DELAY_REASON.RIDER_TRAVEL]: 'the trip to your address',
};

function delayReasonText({ reason, overrunMinutes }) {
  const step = DELAY_REASON_TEXT[reason];
  return step
    ? `The main reason in our records is ${step}: ${plural(overrunMinutes, 'minute')} longer than planned.`
    : 'Our records do not give a reason for the delay.';
}

function delayStatement({ order, tracking, firstEstimate, delay }) {
  if (order.status === ORDER_STATUS.PENDING_PAYMENT) {
    return 'There is no delivery time to compare with, because the order is not confirmed yet.';
  }
  if (isTerminalOrderStatus(order.status) && order.status !== ORDER_STATUS.DELIVERED) {
    return 'This order is closed and is no longer being delivered.';
  }
  if (!firstEstimate) {
    return "I can't tell whether this order is late, because no first estimate was recorded.";
  }
  const first = formatTime(firstEstimate);
  if (order.status === ORDER_STATUS.DELIVERED) {
    if (!delay) return `The first estimate was ${first}.`;
    return delay.isLate
      ? `It arrived ${plural(delay.minutesLate, 'minute')} after the first estimate of ${first}. ${delayReasonText(delay)}`
      : `It arrived by the first estimate of ${first}.`;
  }
  if (tracking.eta.isAvailable) {
    return delay.isLate
      ? `The current estimate is ${plural(delay.minutesLate, 'minute')} later than the first estimate of ${first}. ${delayReasonText(delay)}`
      : `The current estimate is not later than the first estimate of ${first}.`;
  }
  return delay.isLate
    ? `The first estimate of ${first} has passed, so this order is late. ${delayReasonText(delay)}`
    : `The first estimate was ${first}, which has not passed yet.`;
}

const PAYMENT_METHOD_TEXT = {
  CARD: 'card',
  UPI: 'UPI',
  WALLET: 'wallet',
  NET_BANKING: 'net banking',
};

function paymentStatement({ order }) {
  const payment = order.payments[0];
  if (!payment) {
    return 'I found no payment record for this order.';
  }
  const amount = `${payment.currency} ${payment.amount}`;
  if (payment.method === 'CASH_ON_DELIVERY') {
    return `This is a cash on delivery order for ${amount}. No online payment was taken for it.`;
  }
  const subject = `Your ${PAYMENT_METHOD_TEXT[payment.method]} payment of ${amount}`;
  const refunded = `${payment.currency} ${payment.refundedAmount}`;
  return {
    PENDING: `${subject} is recorded as pending. We have no confirmation yet that it succeeded or failed.`,
    AUTHORIZED: `${subject} is authorised but not yet collected.`,
    CAPTURED: `${subject} was received${at(payment.paidAt)}.`,
    FAILED: `${subject} is recorded as failed.`,
    PARTIALLY_REFUNDED: `${subject} was received, and ${refunded} of it is recorded as refunded.`,
    REFUNDED: `${subject} is recorded as refunded in full.`,
  }[payment.status];
}

function refundStatement({ order }) {
  const payment = order.payments[0];
  if (order.refundRequests.length > 0) {
    return order.refundRequests
      .map((refund) => {
        const subject = `A refund of ${payment?.currency ?? order.currency} ${refund.amount}`;
        return {
          PENDING: `${subject} has been requested and is not complete yet.`,
          PROCESSING: `${subject} is being processed and is not complete yet.`,
          FAILED: `${subject} has been requested and is not complete yet.`,
          EXHAUSTED: `${subject} was requested but could not be completed automatically.`,
          SUCCEEDED: `${subject} is recorded as completed.`,
        }[refund.status];
      })
      .join(' ');
  }
  const wasPaid = ['AUTHORIZED', 'CAPTURED'].includes(payment?.status);
  return wasPaid && payment.method !== 'CASH_ON_DELIVERY'
    ? 'No refund request is recorded for this order.'
    : null;
}

const CANCELLED_BY = {
  CUSTOMER: 'from your account',
  RESTAURANT_OWNER: 'by the restaurant',
  ADMIN: 'by our team',
};

const recordedReason = (order) => {
  const reason = order.cancellationReason?.replace(/["\s]+/g, ' ').trim();
  return reason && reason !== PLACEHOLDER_REASON ? reason : null;
};

function cancellationStatement({ order }) {
  if (![ORDER_STATUS.CANCELLED, ORDER_STATUS.FAILED].includes(order.status)) {
    return `Order ${order.orderNumber} is not cancelled.`;
  }
  const by = CANCELLED_BY[order.cancelledByRole];
  const verb = order.status === ORDER_STATUS.CANCELLED ? 'cancelled' : 'closed as not completed';
  const reason = recordedReason(order);
  return sentences(
    `Order ${order.orderNumber} was ${verb}${by ? ` ${by}` : ''}${at(order.cancelledAt)}.`,
    reason ? `The recorded reason is: "${reason}".` : 'No reason was recorded.',
    Number(order.cancellationFee) > 0
      ? `The cancellation fee was ${order.currency} ${order.cancellationFee}.`
      : null,
  );
}

function restaurantStatement({ order }) {
  const { name } = order.restaurant;
  if (order.preparingAt) {
    return sentences(
      `${name} accepted your order${at(order.preparingAt)}.`,
      order.readyAt ? `The food was ready${at(order.readyAt)}.` : null,
      [ORDER_STATUS.CANCELLED, ORDER_STATUS.FAILED].includes(order.status)
        ? 'The order was closed after that.'
        : null,
    );
  }
  switch (order.status) {
    case ORDER_STATUS.PENDING_PAYMENT:
      return `${name} has not accepted your order, because its payment is not confirmed yet.`;
    case ORDER_STATUS.CONFIRMED:
      return `${name} has not accepted your order yet.`;
    case ORDER_STATUS.CANCELLED:
    case ORDER_STATUS.FAILED:
      return `We have no record that ${name} accepted this order before it was closed.`;
    default:
      return `${name} has accepted your order.`;
  }
}

const CAPABILITIES =
  "I can tell you an order's status, the rider's location, the estimated arrival, and what is recorded about its payment, refund or cancellation. I can only look things up. I can't change an order, take a payment or issue a refund.";

const ACCOUNT_STATEMENTS = {
  CAPABILITIES,
  CLARIFY_QUESTION:
    "I'm not sure what you need. You can ask about an order's status, rider, arrival time, payment or cancellation.",
};

/** What can be said without an order. */
export function describeAccount(recentOrders) {
  const order =
    recentOrders.length > 0
      ? 'Which order do you mean? Please choose one of your recent orders and ask again.'
      : 'I found no orders on your account.';
  return { ...ACCOUNT_STATEMENTS, CLARIFY_ORDER: order };
}

/** Everything that can be said about one order, by statement id. */
export function describeOrderFacts(context) {
  const { order, tracking } = context;
  const statements = {
    ...ACCOUNT_STATEMENTS,
    ORDER_STATUS: statusStatement(context),
    RIDER_LOCATION: locationStatement(context),
    ETA: etaStatement(context),
    DELIVERY_DELAY: delayStatement(context),
    PAYMENT: paymentStatement(context),
    REFUND: refundStatement(context),
    CANCELLATION: cancellationStatement(context),
    RESTAURANT_STATUS: restaurantStatement(context),
    RIDER_HELP: tracking.rider
      ? "I can't contact the rider or tell why they have stopped. Please check the tracking page again in a few minutes."
      : null,
    CANCEL_HELP: isTerminalOrderStatus(order.status)
      ? null
      : "I can't cancel an order. If it can still be cancelled, you can do that from the order itself.",
  };
  return Object.fromEntries(Object.entries(statements).filter(([, text]) => text));
}

const ORDER_PLANS = {
  [SUPPORT_INTENT.ORDER_STATUS]: ['ORDER_STATUS', 'ETA'],
  [SUPPORT_INTENT.RIDER_LOCATION]: ['RIDER_LOCATION', 'ORDER_STATUS', 'RIDER_HELP'],
  [SUPPORT_INTENT.DELIVERY_DELAY]: ['ORDER_STATUS', 'DELIVERY_DELAY', 'ETA'],
  [SUPPORT_INTENT.ETA]: ['ETA', 'ORDER_STATUS'],
  [SUPPORT_INTENT.PAYMENT]: ['PAYMENT', 'REFUND'],
  [SUPPORT_INTENT.CANCELLATION]: ['CANCELLATION', 'REFUND', 'CANCEL_HELP'],
  [SUPPORT_INTENT.RESTAURANT_STATUS]: ['RESTAURANT_STATUS'],
};
const GENERAL_PLANS = {
  [SUPPORT_INTENT.GENERAL_SUPPORT]: ['CAPABILITIES'],
  [SUPPORT_INTENT.UNKNOWN]: ['CLARIFY_QUESTION'],
};

/** The statements an answer to each intent must contain, in reading order. */
export function planAnswers(statements, context) {
  // A closed order's status already says that nothing more is coming.
  const isClosed = context && isTerminalOrderStatus(context.order.status);
  return Object.fromEntries(
    Object.values(SUPPORT_INTENT).map((intent) => {
      const orderPlan = context ? ORDER_PLANS[intent] : ['CLARIFY_ORDER'];
      const plan = GENERAL_PLANS[intent] ?? orderPlan;
      return [
        intent,
        plan.filter(
          (id) => statements[id] && !(isClosed && id === 'ETA' && intent !== SUPPORT_INTENT.ETA),
        ),
      ];
    }),
  );
}

/** The structured data behind the statements that were used, and nothing else. */
export function selectFacts({ order, tracking, firstEstimate, delay }, usedIds) {
  const uses = (...ids) => ids.some((id) => usedIds.includes(id));
  const facts = {};
  if (uses('RIDER_LOCATION')) {
    const { locationStatus, location } = tracking;
    facts.riderLocation = {
      locationStatus,
      location: locationStatus === LOCATION_STATUS.FRESH ? location : null,
    };
  }
  if (uses('ETA', 'DELIVERY_DELAY')) {
    const { isAvailable, reason, estimatedDeliveryAt, remainingMinutes, isApproximate } =
      tracking.eta;
    facts.eta = { isAvailable, reason, estimatedDeliveryAt, remainingMinutes, isApproximate };
  }
  if (uses('DELIVERY_DELAY')) {
    facts.firstEstimatedDeliveryAt = firstEstimate;
    facts.delay = delay;
  }
  if (uses('PAYMENT', 'REFUND')) {
    const [payment] = order.payments;
    facts.payment = payment
      ? {
          method: payment.method,
          status: payment.status,
          amount: payment.amount,
          refundedAmount: payment.refundedAmount,
          currency: payment.currency,
          paidAt: payment.paidAt,
        }
      : null;
    facts.refunds = order.refundRequests.map(({ status, amount }) => ({ status, amount }));
  }
  if (uses('CANCELLATION')) {
    facts.cancellation = {
      isCancelled: order.status === ORDER_STATUS.CANCELLED,
      cancelledAt: order.cancelledAt,
      cancelledByRole: order.cancelledByRole,
      reason: recordedReason(order),
    };
  }
  return facts;
}
