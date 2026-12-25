import { Router } from 'express';
import { listPublicRestaurants } from '../controllers/discovery.controller.js';
import {
  createRestaurant,
  deleteStaff,
  getMyRestaurants,
  getRestaurantById,
  getStaff,
  patchRestaurantProfile,
  patchRestaurantStatus,
  patchStaff,
  postStaff,
} from '../controllers/restaurant.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRestaurantAccess } from '../middleware/restaurantAuth.js';
import { validate } from '../middleware/validate.js';
import {
  assignStaffSchema,
  createRestaurantSchema,
  restaurantIdParamSchema,
  staffParamsSchema,
  updateRestaurantProfileSchema,
  updateRestaurantStatusSchema,
  updateStaffSchema,
} from '../validators/restaurant.validator.js';
import { discoverRestaurantsQuerySchema } from '../validators/discovery.validator.js';
import menuRoutes from './menu.routes.js';
import restaurantOrderRoutes from './restaurantOrder.routes.js';

const router = Router();

// Public discovery alias (GET /api/restaurants)
router.get('/', validate(discoverRestaurantsQuerySchema), listPublicRestaurants);

// Onboarding & owner/staff listing
router.post('/', authenticate, validate(createRestaurantSchema), createRestaurant);
router.get('/mine', authenticate, getMyRestaurants);

// Restaurant-scoped profile & availability management
router.get(
  '/:id',
  authenticate,
  validate(restaurantIdParamSchema),
  requireRestaurantAccess({ allowedStaffRoles: ['MANAGER', 'MENU_EDITOR', 'ORDER_OPERATOR'] }),
  getRestaurantById,
);

router.patch(
  '/:id',
  authenticate,
  validate(updateRestaurantProfileSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER'],
    blockSuspendedForNonAdmin: true,
  }),
  patchRestaurantProfile,
);

router.patch(
  '/:id/status',
  authenticate,
  validate(updateRestaurantStatusSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'ORDER_OPERATOR'],
    blockSuspendedForNonAdmin: true,
  }),
  patchRestaurantStatus,
);

// Restaurant-scoped staff management (Owner, MANAGER, or ADMIN)
router.get(
  '/:id/staff',
  authenticate,
  validate(restaurantIdParamSchema),
  requireRestaurantAccess({ allowedStaffRoles: ['MANAGER'] }),
  getStaff,
);

router.post(
  '/:id/staff',
  authenticate,
  validate(assignStaffSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER'],
    blockSuspendedForNonAdmin: true,
  }),
  postStaff,
);

router.patch(
  '/:id/staff/:staffId',
  authenticate,
  validate(updateStaffSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER'],
    blockSuspendedForNonAdmin: true,
  }),
  patchStaff,
);

router.delete(
  '/:id/staff/:staffId',
  authenticate,
  validate(staffParamsSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER'],
    blockSuspendedForNonAdmin: true,
  }),
  deleteStaff,
);

// Stage 3: Restaurant-scoped menu & catalog management
router.use('/:id', menuRoutes);

// Orders Stage 3: Restaurant-scoped order operations
router.use('/:id/orders', restaurantOrderRoutes);

export default router;
