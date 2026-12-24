import { Router } from 'express';
import {
  getPublicItem,
  getPublicMenu,
  getPublicRestaurant,
  listPublicRestaurants,
} from '../controllers/discovery.controller.js';
import { validate } from '../middleware/validate.js';
import {
  discoverRestaurantsQuerySchema,
  publicMenuItemParamSchema,
  publicMenuQuerySchema,
  publicRestaurantParamSchema,
} from '../validators/discovery.validator.js';

const router = Router();

// Public discovery & menu retrieval (no authentication required)
router.get('/', validate(discoverRestaurantsQuerySchema), listPublicRestaurants);
router.get('/:slugOrId', validate(publicRestaurantParamSchema), getPublicRestaurant);
router.get('/:slugOrId/menu', validate(publicMenuQuerySchema), getPublicMenu);
router.get('/:slugOrId/items/:itemId', validate(publicMenuItemParamSchema), getPublicItem);

export default router;
