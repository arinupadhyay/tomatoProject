import { Router } from 'express';
import { adminVerifyRestaurant } from '../controllers/restaurant.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRoles } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import { verifyRestaurantSchema } from '../validators/restaurant.validator.js';

const router = Router();

router.patch(
  '/restaurants/:id/verify',
  authenticate,
  requireRoles('ADMIN'),
  validate(verifyRestaurantSchema),
  adminVerifyRestaurant,
);

export default router;
