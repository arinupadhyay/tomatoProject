import {
  acceptRestaurantOrder,
  listRestaurantOrders,
  prepareRestaurantOrder,
  readyRestaurantOrder,
  rejectRestaurantOrder,
} from '../services/restaurantOrder.service.js';

export async function getRestaurantOrders(req, res) {
  const result = await listRestaurantOrders({
    restaurantId: req.restaurant.id,
    ...req.validated.query,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postAcceptRestaurantOrder(req, res) {
  const result = await acceptRestaurantOrder({
    restaurantId: req.restaurant.id,
    orderId: req.validated.params.orderId,
    auth: req.auth,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postRejectRestaurantOrder(req, res) {
  const result = await rejectRestaurantOrder({
    restaurantId: req.restaurant.id,
    orderId: req.validated.params.orderId,
    auth: req.auth,
    reason: req.body.reason,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postPrepareRestaurantOrder(req, res) {
  const result = await prepareRestaurantOrder({
    restaurantId: req.restaurant.id,
    orderId: req.validated.params.orderId,
    auth: req.auth,
  });
  res.status(200).json({ status: 'ok', data: result });
}

export async function postReadyRestaurantOrder(req, res) {
  const result = await readyRestaurantOrder({
    restaurantId: req.restaurant.id,
    orderId: req.validated.params.orderId,
    auth: req.auth,
  });
  res.status(200).json({ status: 'ok', data: result });
}
