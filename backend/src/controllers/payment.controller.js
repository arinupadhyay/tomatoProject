import { env } from '../config/env.js';
import {
  handlePaymentWebhook,
  initiateOrderPayment,
  reconcilePaymentStatus,
  verifyOrderPayment,
} from '../services/payment.service.js';
import {
  processPendingRefundsBatch,
  retryExhaustedRefundRequest,
} from '../services/refundWorker.service.js';

export async function postInitiatePayment(req, res) {
  const result = await initiateOrderPayment({
    orderId: req.body.orderId,
    customerId: req.auth.userId,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postVerifyPayment(req, res) {
  const result = await verifyOrderPayment({
    customerId: req.auth.userId,
    ...req.body,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postReconcilePayment(req, res) {
  const result = await reconcilePaymentStatus({
    paymentId: req.validated.params.paymentId,
    auth: req.auth,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postPaymentWebhook(req, res) {
  const namedProvider = req.validated?.params.provider;
  const result = await handlePaymentWebhook({
    provider: namedProvider ?? env.paymentProvider,
    // Only /webhooks/:provider still takes the mock gateway's older headers without a timestamp.
    requireTimestamp: !namedProvider,
    rawBody: req.rawBody,
    headers: req.headers,
    body: req.body,
  });
  res.status(result.statusCode).json({
    status: 'ok',
    replayed: result.replayed,
    data: result.data,
  });
}

export async function postAdminProcessRefunds(req, res) {
  const result = await processPendingRefundsBatch({
    batchSize: req.body?.batchSize ?? 10,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postAdminRetryRefund(req, res) {
  const result = await retryExhaustedRefundRequest({
    refundRequestId: req.validated.params.id,
  });
  res.status(200).json({ status: 'ok', data: result });
}
