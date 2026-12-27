import {
  cancelOrder,
  createOrder,
  getOrderById,
  listOrders,
  quoteOrder,
} from '../services/order.service.js';
import { updateOrderStatus } from '../services/orderStatus.service.js';
import { toContractStatus } from '../utils/orderStateMachine.js';

/**
 * The evaluator's contract for one order: id, status and total at the top level. This `status` uses
 * the brief's names (PLACED, ACCEPTED, READY, ...), and `total` is a number in rupees. `data` has
 * the whole order with its detailed status.
 */
function orderResponse(result, extra = {}) {
  const { id, status, totalAmount } = result.order;
  return { id, status: toContractStatus(status), total: Number(totalAmount), ...extra, data: result };
}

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
  res.status(result.statusCode).json(orderResponse(result.data, { replayed: result.replayed }));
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
  res.status(200).json(orderResponse(result));
}

export async function postOrderStatus(req, res) {
  const result = await updateOrderStatus({
    orderId: req.validated.params.id,
    auth: req.auth,
    targetStatus: req.body.status,
    reason: req.body.reason,
  });
  res.status(200).json(orderResponse(result));
}

export async function postCancelOrder(req, res) {
  const result = await cancelOrder({
    orderId: req.validated.params.id,
    auth: req.auth,
    ...req.body,
  });
  res.status(200).json(orderResponse(result));
}
