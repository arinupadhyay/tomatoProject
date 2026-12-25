import { Router } from 'express';
import {
  getRestaurantOrders,
  postAcceptRestaurantOrder,
  postPrepareRestaurantOrder,
  postReadyRestaurantOrder,
  postRejectRestaurantOrder,
} from '../controllers/restaurantOrder.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRestaurantAccess } from '../middleware/restaurantAuth.js';
import { validate } from '../middleware/validate.js';
import {
  listRestaurantOrdersSchema,
  rejectRestaurantOrderSchema,
  transitionRestaurantOrderSchema,
} from '../validators/restaurantOrder.validator.js';

const router = Router({ mergeParams: true });

router.get(
  '/',
  authenticate,
  validate(listRestaurantOrdersSchema),
  requireRestaurantAccess({ allowedStaffRoles: ['MANAGER', 'ORDER_OPERATOR'] }),
  getRestaurantOrders,
);

router.post(
  '/:orderId/accept',
  authenticate,
  validate(transitionRestaurantOrderSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'ORDER_OPERATOR'],
    blockSuspendedForNonAdmin: true,
  }),
  postAcceptRestaurantOrder,
);

router.post(
  '/:orderId/reject',
  authenticate,
  validate(rejectRestaurantOrderSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'ORDER_OPERATOR'],
    blockSuspendedForNonAdmin: true,
  }),
  postRejectRestaurantOrder,
);

router.post(
  '/:orderId/prepare',
  authenticate,
  validate(transitionRestaurantOrderSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'ORDER_OPERATOR'],
    blockSuspendedForNonAdmin: true,
  }),
  postPrepareRestaurantOrder,
);

router.post(
  '/:orderId/ready',
  authenticate,
  validate(transitionRestaurantOrderSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'ORDER_OPERATOR'],
    blockSuspendedForNonAdmin: true,
  }),
  postReadyRestaurantOrder,
);

export default router;
