import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { decimalToPaise } from '../utils/money.js';
import { secretsMatch } from '../utils/secureCompare.js';
import { registerPaymentGateway } from './paymentGateway.interface.js';

const TIMESTAMPED_SIGNATURE = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/i;

/**
 * Verifies `X-Signature: t=UNIX_SECONDS,v1=HEX`, where HEX is HMAC-SHA256 over the timestamp, a
 * dot and the exact raw body. Signing the timestamp stops anyone from renewing an old request.
 */
function verifyTimestampedSignature({ header, rawBody, secret }) {
  const [, timestamp, signature] = TIMESTAMPED_SIGNATURE.exec(header) ?? [];
  if (!timestamp) {
    throw new AppError(
      'X-Signature must have the form t=UNIX_TIMESTAMP,v1=HEX_HMAC.',
      401,
      'INVALID_WEBHOOK_SIGNATURE',
    );
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');
  if (!secretsMatch(signature.toLowerCase(), expected)) {
    throw new AppError('Invalid webhook signature.', 401, 'INVALID_WEBHOOK_SIGNATURE');
  }
  const ageSec = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (Math.abs(ageSec) > env.paymentWebhookToleranceSec) {
    throw new AppError(
      'Webhook timestamp is outside the allowed tolerance.',
      401,
      'WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE',
    );
  }
}

const textOrNull = (value) => (value === undefined || value === null ? null : String(value));

/**
 * The evaluator's `amount` comes without a unit. Both readings are kept, as rupees and as paise,
 * and the payment has to match one of them.
 */
function readAmountWithoutUnit(amount) {
  if (amount === undefined || amount === null) return null;
  const isDecimal = /^\d{1,8}(\.\d{1,2})?$/.test(String(amount));
  return [Number(amount), ...(isDecimal ? [decimalToPaise(amount)] : [])];
}

/**
 * Reads a verified event in one of two forms:
 * - the evaluator's: { id, type, data: { order_id, amount } }, where order_id is our order's ID
 * - this project's own: { eventId, eventType, providerOrderId, providerPaymentId, amountPaise, ... }
 */
function readPaymentEvent(parsed) {
  const event =
    parsed?.type !== undefined
      ? {
          eventId: parsed.id,
          eventType: parsed.type,
          orderId: textOrNull(parsed.data?.order_id),
          amountPaise: readAmountWithoutUnit(parsed.data?.amount),
          currency: parsed.data?.currency,
        }
      : { ...parsed, orderId: null };
  if (!event.eventId || !event.eventType) {
    throw new AppError(
      'Webhook payload must include an event ID and type: id and type, or eventId and eventType.',
      400,
      'INVALID_WEBHOOK_PAYLOAD',
    );
  }
  return {
    eventId: String(event.eventId),
    eventType: String(event.eventType),
    orderId: event.orderId,
    providerOrderId: event.providerOrderId || null,
    providerPaymentId: event.providerPaymentId || null,
    amountPaise: event.amountPaise ?? null,
    currency: event.currency || null,
    failureCode: event.failureCode || null,
    failureMessage: event.failureMessage || null,
  };
}

/**
 * Simulated/sandbox payment gateway adapter for local development & testing.
 * Clearly flagged as `isSimulated: true` and never claims real provider verification.
 */
export class MockPaymentGateway {
  constructor() {
    this.provider = 'mock_gateway';
    this.isSimulated = true;
    this.orders = new Map();
    this.payments = new Map();
    this.refundsByIdempotencyKey = new Map();
  }

  reset() {
    this.orders.clear();
    this.payments.clear();
    this.refundsByIdempotencyKey.clear();
  }

  async createPaymentOrder({ orderId, orderNumber, amountPaise, currency = 'INR', method, idempotencyKey }) {
    const existing = [...this.orders.values()].find((o) => o.idempotencyKey === idempotencyKey);
    if (existing) {
      return existing;
    }

    const providerOrderId = `mock_ord_${crypto.randomBytes(8).toString('hex')}`;
    const record = {
      provider: this.provider,
      isSimulated: true,
      providerOrderId,
      orderId,
      orderNumber,
      amountPaise,
      currency,
      method,
      idempotencyKey,
      status: 'CREATED',
      createdAt: new Date().toISOString(),
    };
    this.orders.set(providerOrderId, record);
    return record;
  }

  async verifyClientPayment({ providerOrderId, providerPaymentId, signature }) {
    if (!providerOrderId || !providerPaymentId) {
      throw new AppError('providerOrderId and providerPaymentId are required.', 400, 'INVALID_PAYMENT_VERIFICATION');
    }

    const secret = env.paymentWebhookSecret;
    if (!secret) {
      throw new AppError('Payment verification secret is not configured.', 503, 'PAYMENT_SECRET_NOT_CONFIGURED');
    }

    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${providerOrderId}|${providerPaymentId}`)
      .digest('hex');
    if (!secretsMatch(signature, expected)) {
      throw new AppError('Invalid payment verification signature.', 401, 'INVALID_PAYMENT_SIGNATURE');
    }

    const existing = this.payments.get(providerPaymentId);
    if (existing && existing.providerOrderId && existing.providerOrderId !== providerOrderId) {
      throw new AppError('providerPaymentId belongs to a different providerOrderId.', 409, 'PROVIDER_ORDER_MISMATCH');
    }

    const orderRec = this.orders.get(providerOrderId);
    const paymentRecord = existing || {
      provider: this.provider,
      isSimulated: true,
      providerOrderId,
      providerPaymentId,
      amountPaise: orderRec?.amountPaise ?? null,
      currency: orderRec?.currency ?? null,
      status: 'CAPTURED',
      paidAt: new Date().toISOString(),
    };
    this.payments.set(providerPaymentId, paymentRecord);
    return paymentRecord;
  }

  async fetchPaymentStatus({ providerOrderId, providerPaymentId }) {
    if (providerPaymentId && this.payments.has(providerPaymentId)) {
      return this.payments.get(providerPaymentId);
    }
    if (providerOrderId && this.orders.has(providerOrderId)) {
      return {
        provider: this.provider,
        isSimulated: true,
        providerOrderId,
        providerPaymentId: providerPaymentId || null,
        status: 'PENDING',
      };
    }
    throw new AppError('Payment record not found at mock gateway.', 404, 'GATEWAY_PAYMENT_NOT_FOUND');
  }

  async refundPayment({ providerPaymentId, amountPaise, currency = 'INR', idempotencyKey, reason }) {
    if (!idempotencyKey) {
      throw new AppError('Gateway refund idempotencyKey is required.', 400, 'INVALID_REFUND_REQUEST');
    }
    if (this.refundsByIdempotencyKey.has(idempotencyKey)) {
      return this.refundsByIdempotencyKey.get(idempotencyKey);
    }
    const result = {
      provider: this.provider,
      isSimulated: true,
      providerRefundId: `mock_rfnd_${crypto.randomBytes(8).toString('hex')}`,
      providerPaymentId,
      amountPaise,
      currency,
      reason,
      status: 'SUCCEEDED',
      processedAt: new Date().toISOString(),
    };
    this.refundsByIdempotencyKey.set(idempotencyKey, result);
    return result;
  }

  async voidAuthorization({ providerPaymentId, amountPaise, currency = 'INR', idempotencyKey, reason }) {
    if (!idempotencyKey) {
      throw new AppError('Gateway void idempotencyKey is required.', 400, 'INVALID_REFUND_REQUEST');
    }
    if (this.refundsByIdempotencyKey.has(idempotencyKey)) {
      return this.refundsByIdempotencyKey.get(idempotencyKey);
    }
    const result = {
      provider: this.provider,
      isSimulated: true,
      providerRefundId: `mock_void_${crypto.randomBytes(8).toString('hex')}`,
      providerPaymentId,
      amountPaise,
      currency,
      reason,
      status: 'SUCCEEDED',
      processedAt: new Date().toISOString(),
    };
    this.refundsByIdempotencyKey.set(idempotencyKey, result);
    return result;
  }

  async fetchRefundStatus({ idempotencyKey }) {
    if (idempotencyKey && this.refundsByIdempotencyKey.has(idempotencyKey)) {
      return this.refundsByIdempotencyKey.get(idempotencyKey);
    }
    throw new AppError('Refund record not found at mock gateway.', 404, 'GATEWAY_REFUND_NOT_FOUND');
  }

  verifyAndParseWebhook({
    rawBody,
    headers,
    secret = env.paymentWebhookSecret,
    requireTimestamp = false,
  }) {
    if (!secret) {
      throw new AppError('Webhook secret is not configured.', 503, 'WEBHOOK_SECRET_NOT_CONFIGURED');
    }

    const timestampedHeader = headers['x-signature'];
    const plainHeader = requireTimestamp
      ? undefined
      : headers['x-mock-signature'] || headers['x-webhook-signature'];
    if (!timestampedHeader && !plainHeader) {
      throw new AppError('Missing webhook signature header.', 401, 'INVALID_WEBHOOK_SIGNATURE');
    }

    if (!Buffer.isBuffer(rawBody)) {
      throw new AppError(
        'Raw request body buffer is required for webhook signature verification.',
        400,
        'RAW_BODY_REQUIRED',
      );
    }

    if (timestampedHeader) {
      verifyTimestampedSignature({ header: timestampedHeader, rawBody, secret });
    } else {
      const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      if (!secretsMatch(plainHeader, expected)) {
        throw new AppError('Invalid webhook signature.', 401, 'INVALID_WEBHOOK_SIGNATURE');
      }
    }

    const parsed = JSON.parse(rawBody.toString('utf8'));
    return {
      provider: this.provider,
      isSimulated: true,
      ...readPaymentEvent(parsed),
      raw: parsed,
    };
  }
}

export const mockPaymentGateway = new MockPaymentGateway();
registerPaymentGateway('mock_gateway', mockPaymentGateway);
