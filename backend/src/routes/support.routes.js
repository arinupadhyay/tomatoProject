import { Router } from 'express';
import { postSupportQuestion } from '../controllers/support.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRoles } from '../middleware/authorize.js';
import { supportRateLimiter } from '../middleware/rateLimiter.js';
import { validate } from '../middleware/validate.js';
import { askSupportSchema } from '../validators/support.validator.js';

const router = Router();

// The limiter counts per customer, so it has to come after authenticate.
router.post(
  '/ask',
  authenticate,
  requireRoles('CUSTOMER'),
  supportRateLimiter,
  validate(askSupportSchema),
  postSupportQuestion,
);

export default router;
