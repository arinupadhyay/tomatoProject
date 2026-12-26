import { Router } from 'express';
import {
  getOrder,
  getOrders,
  postCancelOrder,
  postCreateOrder,
  postDeliveryStatus,
  postOrderQuote,
} from '../controllers/order.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRoles } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import {
  cancelOrderSchema,
  createOrderSchema,
  listOrdersSchema,
  orderIdParamSchema,
  quoteOrderSchema,
  updateDeliveryStatusSchema,
} from '../validators/order.validator.js';

const router = Router();

router.post(
  '/quote',
  authenticate,
  requireRoles('CUSTOMER'),
  validate(quoteOrderSchema),
  postOrderQuote,
);

router.post(
  '/',
  authenticate,
  requireRoles('CUSTOMER'),
  validate(createOrderSchema),
  postCreateOrder,
);

router.get(
  '/',
  authenticate,
  requireRoles('CUSTOMER', 'ADMIN', 'RESTAURANT_OWNER'),
  validate(listOrdersSchema),
  getOrders,
);

router.get(
  '/:id',
  authenticate,
  validate(orderIdParamSchema),
  getOrder,
);

// Riders only. Restaurants use /api/restaurants/:id/orders, and customers use /cancel.
router.post(
  '/:id/status',
  authenticate,
  requireRoles('RIDER'),
  validate(updateDeliveryStatusSchema),
  postDeliveryStatus,
);

router.post(
  '/:id/cancel',
  authenticate,
  validate(cancelOrderSchema),
  postCancelOrder,
);

export default router;
