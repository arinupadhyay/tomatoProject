import { Router } from 'express';
import {
  getOrder,
  getOrders,
  postCancelOrder,
  postCreateOrder,
  postOrderQuote,
  postOrderStatus,
} from '../controllers/order.controller.js';
import { getOrderTracking, streamOrderTracking } from '../controllers/tracking.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRoles } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import {
  cancelOrderSchema,
  createOrderSchema,
  listOrdersSchema,
  orderIdParamSchema,
  quoteOrderSchema,
  updateOrderStatusSchema,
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

// Any role: tracking.service.js decides who may follow this order.
router.get('/:id/track', authenticate, validate(orderIdParamSchema), getOrderTracking);
router.get('/:id/track/stream', authenticate, validate(orderIdParamSchema), streamOrderTracking);

// One endpoint for restaurants, riders and admins: orderStatus.service.js decides which status each
// may set. Customers only have /cancel. The /api/restaurants/:id/orders endpoints still work.
router.post(
  '/:id/status',
  authenticate,
  requireRoles('RESTAURANT_OWNER', 'RIDER', 'ADMIN'),
  validate(updateOrderStatusSchema),
  postOrderStatus,
);

router.post(
  '/:id/cancel',
  authenticate,
  validate(cancelOrderSchema),
  postCancelOrder,
);

export default router;
