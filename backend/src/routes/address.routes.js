import { Router } from 'express';
import { getAddresses, postAddress } from '../controllers/address.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRoles } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import { createAddressSchema } from '../validators/address.validator.js';

const router = Router();

// The owner always comes from the token, so there is no customer ID to pass or to check.
router.get('/', authenticate, requireRoles('CUSTOMER'), getAddresses);
router.post(
  '/',
  authenticate,
  requireRoles('CUSTOMER'),
  validate(createAddressSchema),
  postAddress,
);

export default router;
