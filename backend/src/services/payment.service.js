import { getPrismaClient } from '../config/mysql.js';
import { getPaymentGateway } from '../gateways/paymentGateway.interface.js';
import '../gateways/mockPayment.gateway.js';
import { syncOrderEtaAfterTransitionInTx } from './eta.service.js';
import {
  acquireIdempotencyKey,
  completeIdempotencyRecord,
  failIdempotencyRecord,
  hashRequestPayload,
} from './idempotency.service.js';
import { formatOrder, formatPaymentSummary, formatRefundRequestSummary } from './order.service.js';
import { publishOrderChange } from './trackingEvents.service.js';
import { AppError } from '../utils/AppError.js';
import { decimalToPaise, paiseToDecimalString } from '../utils/money.js';
import { ORDER_STATUS, isTerminalOrderStatus } from '../utils/orderStateMachine.js';
import { PAYMENT_STATUS, canTransitionPaymentStatus } from '../utils/paymentStateMachine.js';

function requirePrisma() {
  const prisma = getPrismaClient();
  if (!prisma) {
    throw new AppError('Database is not configured.', 503, 'DB_UNAVAILABLE');
  }
  return prisma;
}

const EVENT_TYPE_TO_PAYMENT_STATUS = Object.freeze({
  'payment.authorized': PAYMENT_STATUS.AUTHORIZED,
  'payment.captured': PAYMENT_STATUS.CAPTURED,
  'payment.succeeded': PAYMENT_STATUS.CAPTURED,
  'payment.failed': PAYMENT_STATUS.FAILED,
});

/**
 * Initiates a gateway payment order for a PENDING_PAYMENT online order.
 * Calls the payment gateway OUTSIDE any MySQL transaction.
 */
export async function initiateOrderPayment({ orderId, customerId }) {
  const prisma = requirePrisma();

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      payments: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  });

  if (!order) {
    throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }
  if (order.customerId !== customerId) {
    throw new AppError('You do not have permission to pay for this order.', 403, 'FORBIDDEN');
  }
  if (order.status !== ORDER_STATUS.PENDING_PAYMENT) {
    throw new AppError(
      `Order in ${order.status} status cannot initiate payment.`,
      409,
      'INVALID_ORDER_STATE',
    );
  }

  const payment = order.payments[0];
  if (!payment) {
    throw new AppError('Payment record not found for order.', 404, 'PAYMENT_NOT_FOUND');
  }
  if (payment.method === 'CASH_ON_DELIVERY') {
    throw new AppError('Cash on Delivery orders do not require gateway payment.', 409, 'INVALID_PAYMENT_METHOD');
  }
  if (payment.status !== PAYMENT_STATUS.PENDING) {
    throw new AppError(`Payment is already in ${payment.status} status.`, 409, 'INVALID_PAYMENT_STATE');
  }

  const gateway = getPaymentGateway(payment.provider);

  if (payment.providerOrderId) {
    return {
      isSimulated: Boolean(gateway.isSimulated),
      provider: payment.provider,
      providerOrderId: payment.providerOrderId,
      payment: formatPaymentSummary(payment),
    };
  }

  const amountPaise = decimalToPaise(payment.amount, 'payment.amount');

  const gwOrder = await gateway.createPaymentOrder({
    orderId: order.id,
    orderNumber: order.orderNumber,
    amountPaise,
    currency: payment.currency,
    method: payment.method,
    idempotencyKey: `init:${payment.id}`,
  });

  await prisma.payment.updateMany({
    where: {
      id: payment.id,
      providerOrderId: null,
      status: PAYMENT_STATUS.PENDING,
    },
    data: { providerOrderId: gwOrder.providerOrderId },
  });

  const updated = await prisma.payment.findUnique({ where: { id: payment.id } });

  return {
    isSimulated: Boolean(gwOrder.isSimulated),
    provider: payment.provider,
    providerOrderId: updated.providerOrderId || gwOrder.providerOrderId,
    amountPaise,
    currency: payment.currency,
    payment: formatPaymentSummary(updated),
  };
}

function isRetryableTxConflict(err) {
  return (
    err?.code === 'P2034' ||
    err?.code === '1213' ||
    err?.meta?.code === '1213' ||
    /deadlock/i.test(err?.message || '')
  );
}

/**
 * Shared transactional state-machine applier for verified payment status updates
 * (from client verification, reconciliation, or webhooks).
 *
 * Enforces:
 * - Consistent lock ordering: `orders` (`FOR UPDATE`) FIRST, then `payments` (`FOR UPDATE`)
 * - Bounded retry on transient transaction conflicts/deadlocks (no external gateway calls inside)
 * - Out-of-order / duplicate event safety via `canTransitionPaymentStatus`
 * - Amount, currency, and providerPaymentId validation
 * - Late capture on CANCELLED/FAILED orders NEVER revives the order and instead
 *   creates a durable `RefundRequest` (`REFUND` or `VOID_RELEASE`)
 */
async function applyVerifiedPaymentStatus({
  paymentId,
  targetPaymentStatus,
  providerPaymentId = null,
  providerEventId = null,
  expectedAmountPaise = null,
  expectedCurrency = null,
  failureCode = null,
  failureMessage = null,
  actorUserId = null,
  actorRole = 'SYSTEM',
  sourceLabel = 'gateway',
}) {
  const prisma = requirePrisma();
  const paymentLookup = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: { id: true, orderId: true },
  });
  if (!paymentLookup) {
    throw new AppError('Payment not found.', 404, 'PAYMENT_NOT_FOUND');
  }

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const now = new Date();
      const result = await prisma.$transaction(async (tx) => {
        // 1. Always lock Order FIRST (matches cancelOrder & rejectRestaurantOrder)
        const orderRows = await tx.$queryRaw`
          SELECT id, status, version
          FROM orders
          WHERE id = ${paymentLookup.orderId}
          FOR UPDATE
        `;
        const lockedOrder = orderRows[0];
        if (!lockedOrder) {
          throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
        }

        // 2. Lock Payment SECOND
        const payRows = await tx.$queryRaw`
          SELECT id, orderId, status, method, amount, currency, refundedAmount, provider, providerOrderId, providerPaymentId, version
          FROM payments
          WHERE id = ${paymentId}
          FOR UPDATE
        `;
        const lockedPayment = payRows[0];
        if (!lockedPayment || lockedPayment.orderId !== lockedOrder.id) {
          throw new AppError('Payment not found.', 404, 'PAYMENT_NOT_FOUND');
        }

        if (lockedPayment.method === 'CASH_ON_DELIVERY') {
          throw new AppError('COD payments cannot be updated by gateway events.', 409, 'INVALID_PAYMENT_METHOD');
        }

        if (
          providerPaymentId &&
          lockedPayment.providerPaymentId &&
          lockedPayment.providerPaymentId !== providerPaymentId
        ) {
          throw new AppError(
            'providerPaymentId does not match the existing payment reference.',
            409,
            'PROVIDER_PAYMENT_MISMATCH',
          );
        }

        if (
          targetPaymentStatus === PAYMENT_STATUS.CAPTURED ||
          targetPaymentStatus === PAYMENT_STATUS.AUTHORIZED
        ) {
          if (expectedAmountPaise !== null && expectedAmountPaise !== undefined) {
            // Several values mean the sender's unit is not known, see mockPayment.gateway.js.
            const expected = [expectedAmountPaise].flat().map(Number);
            const persistedPaise = decimalToPaise(lockedPayment.amount, 'payment.amount');
            if (!expected.includes(persistedPaise)) {
              throw new AppError(
                'Payment amount does not match expected order payment amount.',
                400,
                'PAYMENT_AMOUNT_MISMATCH',
              );
            }
          }
          if (expectedCurrency && String(expectedCurrency).toUpperCase() !== lockedPayment.currency) {
            throw new AppError(
              'Payment currency does not match expected order payment currency.',
              400,
              'PAYMENT_CURRENCY_MISMATCH',
            );
          }
        }

        // Out-of-order or duplicate event: already in target status or cannot transition
        if (
          lockedPayment.status === targetPaymentStatus ||
          !canTransitionPaymentStatus(lockedPayment.status, targetPaymentStatus)
        ) {
          const currentOrder = await tx.order.findUnique({
            where: { id: lockedOrder.id },
            include: {
              restaurant: { select: { id: true, name: true, slug: true, city: true } },
              payments: { orderBy: { createdAt: 'desc' } },
              refundRequests: { orderBy: { createdAt: 'desc' } },
            },
          });
          return {
            ignored: true,
            reason: `Ignored ${targetPaymentStatus} because payment is in ${lockedPayment.status} status.`,
            order: formatOrder(currentOrder),
            payment: formatPaymentSummary(currentOrder.payments.find((p) => p.id === lockedPayment.id) || currentOrder.payments[0]),
            refundRequest: null,
          };
        }

        const paymentUpdate = {
          status: targetPaymentStatus,
          version: { increment: 1 },
          ...(providerPaymentId && !lockedPayment.providerPaymentId ? { providerPaymentId } : {}),
          ...(providerEventId ? { providerEventId } : {}),
        };

        if (targetPaymentStatus === PAYMENT_STATUS.CAPTURED) {
          paymentUpdate.paidAt = now;
        } else if (targetPaymentStatus === PAYMENT_STATUS.FAILED) {
          paymentUpdate.failureCode = failureCode || 'PAYMENT_FAILED';
          paymentUpdate.failureMessage = failureMessage || 'Payment failed at gateway.';
        }

        await tx.payment.update({
          where: { id: lockedPayment.id },
          data: paymentUpdate,
        });

        let createdRefundRequest = null;

        // Order lifecycle handling: never revive CANCELLED/FAILED/terminal orders
        if (
          (targetPaymentStatus === PAYMENT_STATUS.CAPTURED ||
            targetPaymentStatus === PAYMENT_STATUS.AUTHORIZED) &&
          lockedOrder.status === ORDER_STATUS.PENDING_PAYMENT
        ) {
          const confirmed = await tx.order.updateMany({
            where: {
              id: lockedOrder.id,
              version: lockedOrder.version,
              status: ORDER_STATUS.PENDING_PAYMENT,
            },
            data: {
              status: ORDER_STATUS.CONFIRMED,
              confirmedAt: now,
              version: { increment: 1 },
            },
          });

          // Roll back rather than keep a captured payment on an unconfirmed order.
          if (confirmed.count !== 1) {
            throw new AppError('Order state changed concurrently; please retry.', 409, 'ORDER_CONFLICT');
          }

          await tx.orderStatusHistory.create({
            data: {
              orderId: lockedOrder.id,
              fromStatus: ORDER_STATUS.PENDING_PAYMENT,
              toStatus: ORDER_STATUS.CONFIRMED,
              actorUserId,
              actorRole,
              reason: `Payment ${targetPaymentStatus.toLowerCase()} via ${sourceLabel}`,
              metadataJson: {
                paymentId: lockedPayment.id,
                providerPaymentId,
                providerEventId,
              },
            },
          });

          await syncOrderEtaAfterTransitionInTx(tx, { orderId: lockedOrder.id });
        } else if (
          (targetPaymentStatus === PAYMENT_STATUS.CAPTURED ||
            targetPaymentStatus === PAYMENT_STATUS.AUTHORIZED) &&
          isTerminalOrderStatus(lockedOrder.status) &&
          lockedOrder.status !== ORDER_STATUS.DELIVERED
        ) {
          // Late payment capture/auth after order was CANCELLED or FAILED:
          // Do NOT revive the order; create a durable RefundRequest or VoidRelease!
          const reqType = targetPaymentStatus === PAYMENT_STATUS.AUTHORIZED ? 'VOID_RELEASE' : 'REFUND';
          const refundIdemKey = `late-capture:${lockedOrder.id}:${lockedPayment.id}:${reqType}`;
          const existingReq = await tx.refundRequest.findUnique({
            where: { idempotencyKey: refundIdemKey },
          });
          if (!existingReq) {
            createdRefundRequest = await tx.refundRequest.create({
              data: {
                orderId: lockedOrder.id,
                paymentId: lockedPayment.id,
                type: reqType,
                idempotencyKey: refundIdemKey,
                amount: paiseToDecimalString(decimalToPaise(lockedPayment.amount, 'payment.amount')),
                reason: `Late ${targetPaymentStatus} after order became ${lockedOrder.status}`,
                status: 'PENDING',
              },
            });
          }
        }

        const updatedOrder = await tx.order.findUnique({
          where: { id: lockedOrder.id },
          include: {
            restaurant: { select: { id: true, name: true, slug: true, city: true } },
            payments: { orderBy: { createdAt: 'desc' } },
            refundRequests: { orderBy: { createdAt: 'desc' } },
            statusHistory: { orderBy: { createdAt: 'asc' } },
          },
        });

        return {
          ignored: false,
          order: formatOrder(updatedOrder),
          payment: formatPaymentSummary(updatedOrder.payments.find((p) => p.id === lockedPayment.id)),
          refundRequest: formatRefundRequestSummary(createdRefundRequest),
        };
      });
      void publishOrderChange(paymentLookup.orderId);
      return result;
    } catch (err) {
      if (isRetryableTxConflict(err) && attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 20 * attempt));
        continue;
      }
      throw err;
    }
  }
}

export async function verifyOrderPayment({
  orderId,
  customerId,
  providerOrderId,
  providerPaymentId,
  signature,
}) {
  const prisma = requirePrisma();
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, slug: true, city: true } },
      payments: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
  });

  if (!order) {
    throw new AppError('Order not found.', 404, 'ORDER_NOT_FOUND');
  }
  if (order.customerId !== customerId) {
    throw new AppError('You do not have permission to verify this payment.', 403, 'FORBIDDEN');
  }

  const payment = order.payments[0];
  if (!payment) {
    throw new AppError('Payment not found.', 404, 'PAYMENT_NOT_FOUND');
  }
  if (payment.method === 'CASH_ON_DELIVERY') {
    throw new AppError('Cash on Delivery orders cannot be verified via gateway.', 409, 'INVALID_PAYMENT_METHOD');
  }
  if (!payment.providerOrderId) {
    throw new AppError('Payment has not been initiated with the gateway.', 409, 'PAYMENT_NOT_INITIATED');
  }
  if (!providerOrderId || payment.providerOrderId !== providerOrderId) {
    throw new AppError('providerOrderId does not match order payment.', 400, 'PROVIDER_ORDER_MISMATCH');
  }
  if (!providerPaymentId) {
    throw new AppError('providerPaymentId is required.', 400, 'INVALID_PAYMENT_VERIFICATION');
  }
  if (payment.providerPaymentId && payment.providerPaymentId !== providerPaymentId) {
    throw new AppError('providerPaymentId does not match existing payment record.', 409, 'PROVIDER_PAYMENT_MISMATCH');
  }

  const gateway = getPaymentGateway(payment.provider);
  const gwResult = await gateway.verifyClientPayment({
    providerOrderId,
    providerPaymentId,
    signature,
  });

  if (gwResult?.status === PAYMENT_STATUS.PENDING) {
    return {
      isSimulated: Boolean(gwResult.isSimulated),
      pending: true,
      ignored: true,
      reason: 'Payment is still pending at the gateway.',
      order: formatOrder(order),
      payment: formatPaymentSummary(payment),
      refundRequest: null,
    };
  }

  if (
    gwResult?.status !== PAYMENT_STATUS.CAPTURED &&
    gwResult?.status !== PAYMENT_STATUS.AUTHORIZED &&
    gwResult?.status !== PAYMENT_STATUS.FAILED
  ) {
    throw new AppError(
      `Unsupported gateway verification status: ${String(gwResult?.status ?? 'UNKNOWN')}.`,
      502,
      'UNSUPPORTED_GATEWAY_STATUS',
    );
  }

  const applied = await applyVerifiedPaymentStatus({
    paymentId: payment.id,
    targetPaymentStatus: gwResult.status,
    providerPaymentId: gwResult.providerPaymentId || providerPaymentId,
    expectedAmountPaise: gwResult.amountPaise ?? null,
    expectedCurrency: gwResult.currency ?? null,
    failureCode: gwResult.failureCode ?? null,
    failureMessage: gwResult.failureMessage ?? null,
    actorUserId: customerId,
    actorRole: 'CUSTOMER',
    sourceLabel: 'client_verify',
  });

  return {
    isSimulated: Boolean(gwResult.isSimulated),
    ...applied,
  };
}

export async function reconcilePaymentStatus({ paymentId, auth }) {
  const prisma = requirePrisma();
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { order: true },
  });

  if (!payment) {
    throw new AppError('Payment not found.', 404, 'PAYMENT_NOT_FOUND');
  }
  if (auth.activeRole === 'CUSTOMER' && payment.order.customerId !== auth.userId) {
    throw new AppError('You do not have permission to reconcile this payment.', 403, 'FORBIDDEN');
  }
  if (payment.method === 'CASH_ON_DELIVERY') {
    return { isSimulated: false, ignored: true, payment: formatPaymentSummary(payment) };
  }

  const gateway = getPaymentGateway(payment.provider);
  const gwStatus = await gateway.fetchPaymentStatus({
    providerOrderId: payment.providerOrderId,
    providerPaymentId: payment.providerPaymentId,
  });

  if (![PAYMENT_STATUS.AUTHORIZED, PAYMENT_STATUS.CAPTURED, PAYMENT_STATUS.FAILED].includes(gwStatus.status)) {
    return {
      isSimulated: Boolean(gwStatus.isSimulated),
      ignored: true,
      payment: formatPaymentSummary(payment),
    };
  }

  const applied = await applyVerifiedPaymentStatus({
    paymentId: payment.id,
    targetPaymentStatus: gwStatus.status,
    providerPaymentId: gwStatus.providerPaymentId,
    expectedAmountPaise: gwStatus.amountPaise ?? null,
    expectedCurrency: gwStatus.currency ?? null,
    actorUserId: auth.userId,
    actorRole: auth.activeRole,
    sourceLabel: 'reconcile',
  });

  return {
    isSimulated: Boolean(gwStatus.isSimulated),
    ...applied,
  };
}

export async function handlePaymentWebhook({
  provider,
  rawBody,
  headers,
  body,
  requireTimestamp = false,
}) {
  const gateway = getPaymentGateway(provider);
  const event = gateway.verifyAndParseWebhook({ rawBody, headers, requireTimestamp });

  const prisma = requirePrisma();
  const idemKey = `${provider}:${event.eventId}`;
  const requestHash = hashRequestPayload(body ?? event.raw);

  const acq = await acquireIdempotencyKey({
    scope: 'PAYMENT_WEBHOOK',
    actorKey: provider,
    idempotencyKey: idemKey,
    requestHash,
  });

  if (acq.action === 'REPLAY') {
    return {
      replayed: true,
      statusCode: acq.responseStatus,
      data: acq.responseBody,
    };
  }

  try {
    const targetPaymentStatus = EVENT_TYPE_TO_PAYMENT_STATUS[event.eventType];
    if (!targetPaymentStatus) {
      const ignoredBody = {
        isSimulated: Boolean(event.isSimulated),
        ignored: true,
        eventId: event.eventId,
        eventType: event.eventType,
      };
      await prisma.$transaction(async (tx) => {
        await completeIdempotencyRecord(tx, acq.recordId, {
          responseStatus: 200,
          responseBody: ignoredBody,
          expectedLeaseExpiresAt: acq.leaseExpiresAt,
        });
      });
      return { replayed: false, statusCode: 200, data: ignoredBody };
    }

    if (!event.providerPaymentId && !event.providerOrderId && !event.orderId) {
      throw new AppError(
        'Webhook payload must include data.order_id, providerPaymentId or providerOrderId.',
        400,
        'INVALID_WEBHOOK_PAYLOAD',
      );
    }

    const payment = await prisma.payment.findFirst({
      where: {
        provider,
        // An event that names our order needs no earlier POST /api/payments/initiate.
        OR: [
          ...(event.orderId ? [{ orderId: event.orderId }] : []),
          ...(event.providerPaymentId ? [{ providerPaymentId: event.providerPaymentId }] : []),
          ...(event.providerOrderId ? [{ providerOrderId: event.providerOrderId }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!payment) {
      throw new AppError(
        `No payment found for webhook event ${event.eventId}.`,
        404,
        'PAYMENT_NOT_FOUND',
      );
    }

    const applied = await applyVerifiedPaymentStatus({
      paymentId: payment.id,
      targetPaymentStatus,
      providerPaymentId: event.providerPaymentId,
      providerEventId: event.eventId,
      expectedAmountPaise: event.amountPaise ?? null,
      expectedCurrency: event.currency ?? null,
      failureCode: event.failureCode,
      failureMessage: event.failureMessage,
      actorUserId: null,
      actorRole: 'SYSTEM',
      sourceLabel: `webhook:${provider}`,
    });

    const responseBody = {
      isSimulated: Boolean(event.isSimulated),
      eventId: event.eventId,
      eventType: event.eventType,
      ...applied,
    };

    await prisma.$transaction(async (tx) => {
      await completeIdempotencyRecord(tx, acq.recordId, {
        resourceId: payment.id,
        responseStatus: 200,
        responseBody,
        expectedLeaseExpiresAt: acq.leaseExpiresAt,
      });
    });

    return { replayed: false, statusCode: 200, data: responseBody };
  } catch (err) {
    await failIdempotencyRecord(acq.recordId, acq.leaseExpiresAt);
    throw err;
  }
}
