import { AppError } from './AppError.js';

export const ORDER_STATUS = Object.freeze({
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  CONFIRMED: 'CONFIRMED',
  PREPARING: 'PREPARING',
  READY_FOR_PICKUP: 'READY_FOR_PICKUP',
  SEARCHING_RIDER: 'SEARCHING_RIDER',
  RIDER_ASSIGNED: 'RIDER_ASSIGNED',
  PICKED_UP: 'PICKED_UP',
  OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
  FAILED: 'FAILED',
});

/** The internship brief's names for the statuses that have another name here. */
const CONTRACT_STATUS = Object.freeze({
  PENDING_PAYMENT: 'PLACED',
  CONFIRMED: 'PLACED',
  PREPARING: 'ACCEPTED',
  READY_FOR_PICKUP: 'READY',
  SEARCHING_RIDER: 'READY',
  RIDER_ASSIGNED: 'READY',
  OUT_FOR_DELIVERY: 'PICKED_UP',
});

export const toContractStatus = (status) => CONTRACT_STATUS[status] ?? status;

/** The brief's names a request may use for the status it wants to set. */
export const REQUEST_STATUS_ALIASES = Object.freeze({
  ACCEPTED: ORDER_STATUS.PREPARING,
  READY: ORDER_STATUS.READY_FOR_PICKUP,
});

export const TERMINAL_ORDER_STATUSES = Object.freeze(
  new Set([ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED, ORDER_STATUS.FAILED]),
);

const ALLOWED_ORDER_TRANSITIONS = Object.freeze({
  PENDING_PAYMENT: new Set([ORDER_STATUS.CONFIRMED, ORDER_STATUS.CANCELLED, ORDER_STATUS.FAILED]),
  CONFIRMED: new Set([ORDER_STATUS.PREPARING, ORDER_STATUS.CANCELLED, ORDER_STATUS.FAILED]),
  PREPARING: new Set([ORDER_STATUS.READY_FOR_PICKUP, ORDER_STATUS.CANCELLED, ORDER_STATUS.FAILED]),
  READY_FOR_PICKUP: new Set([ORDER_STATUS.SEARCHING_RIDER, ORDER_STATUS.CANCELLED, ORDER_STATUS.FAILED]),
  SEARCHING_RIDER: new Set([ORDER_STATUS.RIDER_ASSIGNED, ORDER_STATUS.CANCELLED, ORDER_STATUS.FAILED]),
  RIDER_ASSIGNED: new Set([
    ORDER_STATUS.PICKED_UP,
    ORDER_STATUS.SEARCHING_RIDER,
    ORDER_STATUS.CANCELLED,
    ORDER_STATUS.FAILED,
  ]),
  PICKED_UP: new Set([
    ORDER_STATUS.OUT_FOR_DELIVERY,
    ORDER_STATUS.DELIVERED,
    ORDER_STATUS.FAILED,
  ]),
  OUT_FOR_DELIVERY: new Set([ORDER_STATUS.DELIVERED, ORDER_STATUS.FAILED]),
  DELIVERED: new Set(),
  CANCELLED: new Set(),
  FAILED: new Set(),
});

const CUSTOMER_FREE_CANCEL_STATUSES = new Set([
  ORDER_STATUS.PENDING_PAYMENT,
  ORDER_STATUS.CONFIRMED,
]);

const CUSTOMER_FEE_CANCEL_STATUSES = new Set([
  ORDER_STATUS.PREPARING,
  ORDER_STATUS.READY_FOR_PICKUP,
  ORDER_STATUS.SEARCHING_RIDER,
]);

const RESTAURANT_CANCEL_OR_FAIL_STATUSES = new Set([
  ORDER_STATUS.CONFIRMED,
  ORDER_STATUS.PREPARING,
  ORDER_STATUS.READY_FOR_PICKUP,
]);

export function isTerminalOrderStatus(status) {
  return TERMINAL_ORDER_STATUSES.has(status);
}

export function canTransitionOrderStatus(fromStatus, toStatus) {
  const allowed = ALLOWED_ORDER_TRANSITIONS[fromStatus];
  return Boolean(allowed && allowed.has(toStatus));
}

export function assertOrderTransition(fromStatus, toStatus) {
  if (!canTransitionOrderStatus(fromStatus, toStatus)) {
    throw new AppError(
      `Invalid order transition from ${fromStatus} to ${toStatus}.`,
      409,
      'INVALID_ORDER_TRANSITION',
    );
  }
}

/**
 * Evaluates actor-aware cancellation/failure rules and returns:
 * - targetStatus: 'CANCELLED' | 'FAILED'
 * - cancellationFeePaise: integer paise charged to customer (0 for restaurant rejection/failure & pre-prep)
 * - refundPaise: integer paise to refund/release from payment
 * - refundType: 'REFUND' | 'VOID_RELEASE' | null (null when COD or refundPaise === 0)
 */
export function evaluateCancellationPolicy({
  orderStatus,
  totalAmountPaise,
  actorType, // 'CUSTOMER' | 'RESTAURANT' | 'ADMIN' | 'SYSTEM'
  targetStatus = ORDER_STATUS.CANCELLED,
  configuredPostPrepFeePaise = 0,
  adminFeeOverridePaise = null,
  paymentMethod,
  paymentStatus,
  capturedPaise = 0,
  alreadyRefundedPaise = 0,
}) {
  if (isTerminalOrderStatus(orderStatus)) {
    throw new AppError(
      `Order in terminal status ${orderStatus} cannot be cancelled.`,
      409,
      'ORDER_ALREADY_TERMINAL',
    );
  }

  if (targetStatus !== ORDER_STATUS.CANCELLED && targetStatus !== ORDER_STATUS.FAILED) {
    throw new AppError('Invalid cancellation target status.', 400, 'INVALID_ORDER_TRANSITION');
  }

  let cancellationFeePaise = 0;

  if (actorType === 'CUSTOMER') {
    if (targetStatus !== ORDER_STATUS.CANCELLED) {
      throw new AppError('Customers may only cancel orders.', 403, 'FORBIDDEN');
    }
    if (CUSTOMER_FREE_CANCEL_STATUSES.has(orderStatus)) {
      cancellationFeePaise = 0;
    } else if (CUSTOMER_FEE_CANCEL_STATUSES.has(orderStatus)) {
      cancellationFeePaise = Math.min(Math.max(0, configuredPostPrepFeePaise), totalAmountPaise);
    } else {
      throw new AppError(
        `Customer cannot cancel an order in ${orderStatus} status.`,
        409,
        'CANCELLATION_NOT_ALLOWED',
      );
    }
  } else if (actorType === 'RESTAURANT') {
    if (!RESTAURANT_CANCEL_OR_FAIL_STATUSES.has(orderStatus)) {
      throw new AppError(
        `Restaurant cannot reject or fail an order in ${orderStatus} status.`,
        409,
        'CANCELLATION_NOT_ALLOWED',
      );
    }
    // Restaurant rejection or restaurant-initiated failure must NEVER charge the customer a fee.
    cancellationFeePaise = 0;
  } else if (actorType === 'ADMIN' || actorType === 'SYSTEM') {
    cancellationFeePaise =
      adminFeeOverridePaise !== null && adminFeeOverridePaise !== undefined
        ? Math.min(Math.max(0, adminFeeOverridePaise), totalAmountPaise)
        : 0;
  } else {
    throw new AppError('Invalid cancellation actor.', 400, 'INVALID_ACTOR');
  }

  // COD & non-gateway-charged states never create gateway RefundRequests.
  let refundPaise = 0;
  let refundType = null;

  if (paymentMethod && paymentMethod !== 'CASH_ON_DELIVERY') {
    if (paymentStatus === 'AUTHORIZED') {
      // Uncaptured authorization requires a full void/release, never a captured-payment refund.
      refundPaise = Math.max(0, capturedPaise);
      refundType = refundPaise > 0 ? 'VOID_RELEASE' : null;
    } else if (paymentStatus === 'CAPTURED' || paymentStatus === 'PARTIALLY_REFUNDED') {
      const remainingRefundable = Math.max(0, capturedPaise - alreadyRefundedPaise);
      const netRefund = Math.max(0, remainingRefundable - cancellationFeePaise);
      refundPaise = netRefund;
      refundType = refundPaise > 0 ? 'REFUND' : null;
    }
  }

  return {
    targetStatus,
    cancellationFeePaise,
    refundPaise,
    refundType,
  };
}
