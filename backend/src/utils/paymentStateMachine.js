import { AppError } from './AppError.js';

export const PAYMENT_STATUS = Object.freeze({
  PENDING: 'PENDING',
  AUTHORIZED: 'AUTHORIZED',
  CAPTURED: 'CAPTURED',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED',
  PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
});

const ALLOWED_PAYMENT_TRANSITIONS = Object.freeze({
  PENDING: new Set([
    PAYMENT_STATUS.AUTHORIZED,
    PAYMENT_STATUS.CAPTURED,
    PAYMENT_STATUS.FAILED,
  ]),
  AUTHORIZED: new Set([
    PAYMENT_STATUS.CAPTURED,
    PAYMENT_STATUS.FAILED,
    PAYMENT_STATUS.REFUNDED, // Void / authorization release
  ]),
  CAPTURED: new Set([
    PAYMENT_STATUS.PARTIALLY_REFUNDED,
    PAYMENT_STATUS.REFUNDED,
  ]),
  PARTIALLY_REFUNDED: new Set([
    PAYMENT_STATUS.PARTIALLY_REFUNDED,
    PAYMENT_STATUS.REFUNDED,
  ]),
  FAILED: new Set(),
  REFUNDED: new Set(),
});

export function canTransitionPaymentStatus(fromStatus, toStatus) {
  const allowed = ALLOWED_PAYMENT_TRANSITIONS[fromStatus];
  return Boolean(allowed && allowed.has(toStatus));
}

export function assertPaymentTransition(fromStatus, toStatus) {
  if (!canTransitionPaymentStatus(fromStatus, toStatus)) {
    throw new AppError(
      `Invalid payment transition from ${fromStatus} to ${toStatus}.`,
      409,
      'INVALID_PAYMENT_TRANSITION',
    );
  }
}

/**
 * Computes the next PaymentStatus and cumulative refundedAmountPaise when applying
 * a refund or void/release, strictly preventing over-refunding.
 */
export function computeNextRefundState({
  currentStatus,
  paymentAmountPaise,
  alreadyRefundedPaise,
  refundDeltaPaise,
  requestType = 'REFUND',
}) {
  if (!Number.isSafeInteger(refundDeltaPaise) || refundDeltaPaise <= 0) {
    throw new AppError('Refund amount must be a positive integer in paise.', 400, 'INVALID_REFUND_AMOUNT');
  }

  if (requestType === 'VOID_RELEASE') {
    if (currentStatus !== PAYMENT_STATUS.AUTHORIZED) {
      throw new AppError(
        `Cannot void/release payment in ${currentStatus} status.`,
        409,
        'INVALID_PAYMENT_TRANSITION',
      );
    }
    return {
      nextStatus: PAYMENT_STATUS.REFUNDED,
      nextRefundedPaise: paymentAmountPaise,
    };
  }

  if (
    currentStatus !== PAYMENT_STATUS.CAPTURED &&
    currentStatus !== PAYMENT_STATUS.PARTIALLY_REFUNDED
  ) {
    throw new AppError(
      `Cannot refund payment in ${currentStatus} status.`,
      409,
      'INVALID_PAYMENT_TRANSITION',
    );
  }

  const nextRefundedPaise = alreadyRefundedPaise + refundDeltaPaise;
  if (nextRefundedPaise > paymentAmountPaise) {
    throw new AppError(
      'Refund exceeds remaining refundable payment balance.',
      409,
      'OVER_REFUND_REJECTED',
    );
  }

  const nextStatus =
    nextRefundedPaise === paymentAmountPaise
      ? PAYMENT_STATUS.REFUNDED
      : PAYMENT_STATUS.PARTIALLY_REFUNDED;

  return {
    nextStatus,
    nextRefundedPaise,
  };
}
