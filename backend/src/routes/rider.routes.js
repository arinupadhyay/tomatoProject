import { Router } from 'express';
import {
  getRiderOffers,
  patchRiderAvailability,
  postAcceptOffer,
  postRejectOffer,
  postRiderLocation,
} from '../controllers/rider.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireOwnership, requireRoles } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import { getRiderOwnerId } from '../services/rider.service.js';
import {
  acceptOfferSchema,
  listRiderOffersSchema,
  rejectOfferSchema,
  updateRiderAvailabilitySchema,
  updateRiderLocationSchema,
} from '../validators/rider.validator.js';

const router = Router();

const requireOwnRiderProfile = requireOwnership((req) => getRiderOwnerId(req.params.id), {
  allowAdminBypass: false,
});

router.post(
  '/:id/location',
  authenticate,
  requireRoles('RIDER'),
  validate(updateRiderLocationSchema),
  requireOwnRiderProfile,
  postRiderLocation,
);

router.patch(
  '/:id/availability',
  authenticate,
  requireRoles('RIDER'),
  validate(updateRiderAvailabilitySchema),
  requireOwnRiderProfile,
  patchRiderAvailability,
);

router.get(
  '/:id/offers',
  authenticate,
  requireRoles('RIDER'),
  validate(listRiderOffersSchema),
  requireOwnRiderProfile,
  getRiderOffers,
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRoles('RIDER'),
  validate(acceptOfferSchema),
  requireOwnRiderProfile,
  postAcceptOffer,
);

router.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  requireRoles('RIDER'),
  validate(rejectOfferSchema),
  requireOwnRiderProfile,
  postRejectOffer,
);

export default router;
