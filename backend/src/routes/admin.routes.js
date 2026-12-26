import { Router } from 'express';
import {
  postAdminProcessRefunds,
  postAdminRetryRefund,
} from '../controllers/payment.controller.js';
import { adminVerifyRestaurant } from '../controllers/restaurant.controller.js';
import { adminVerifyRider } from '../controllers/rider.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRoles } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import {
  processRefundsSchema,
  refundIdParamsSchema,
} from '../validators/payment.validator.js';
import { verifyRestaurantSchema } from '../validators/restaurant.validator.js';
import { verifyRiderSchema } from '../validators/rider.validator.js';

const router = Router();

router.patch(
  '/restaurants/:id/verify',
  authenticate,
  requireRoles('ADMIN'),
  validate(verifyRestaurantSchema),
  adminVerifyRestaurant,
);

router.patch(
  '/riders/:id/verify',
  authenticate,
  requireRoles('ADMIN'),
  validate(verifyRiderSchema),
  adminVerifyRider,
);

router.post(
  '/refunds/process',
  authenticate,
  requireRoles('ADMIN'),
  validate(processRefundsSchema),
  postAdminProcessRefunds,
);

router.post(
  '/refunds/:id/retry',
  authenticate,
  requireRoles('ADMIN'),
  validate(refundIdParamsSchema),
  postAdminRetryRefund,
);

export default router;
