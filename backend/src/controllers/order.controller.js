import { updateDeliveryStatus } from '../services/delivery.service.js';
import {
  cancelOrder,
  createOrder,
  getOrderById,
  listOrders,
  quoteOrder,
} from '../services/order.service.js';

export async function postOrderQuote(req, res) {
  const quote = await quoteOrder({
    customerId: req.auth.userId,
    ...req.body,
  });
  res.status(200).json({ status: 'ok', data: { quote } });
}

export async function postCreateOrder(req, res) {
  const idempotencyKey = req.get('Idempotency-Key') || req.get('idempotency-key');
  const result = await createOrder({
    customerId: req.auth.userId,
    idempotencyKey,
    ...req.body,
  });
  res.status(result.statusCode).json({
    status: 'ok',
    replayed: result.replayed,
    data: result.data,
  });
}

export async function getOrders(req, res) {
  const result = await listOrders({
    auth: req.auth,
    ...req.validated.query,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function getOrder(req, res) {
  const result = await getOrderById({
    orderId: req.validated.params.id,
    auth: req.auth,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postDeliveryStatus(req, res) {
  const result = await updateDeliveryStatus({
    orderId: req.validated.params.id,
    userId: req.auth.userId,
    targetStatus: req.body.status,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postCancelOrder(req, res) {
  const result = await cancelOrder({
    orderId: req.validated.params.id,
    auth: req.auth,
    ...req.body,
  });
  res.status(200).json({ status: 'ok', data: result });
}
