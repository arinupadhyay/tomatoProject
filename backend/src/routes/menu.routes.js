import { Router } from 'express';
import {
  deleteCategory,
  deleteMenuItem,
  getCategories,
  getMenuItem,
  getMenuItems,
  patchCatalogProfile,
  patchCategory,
  patchCategoryStatus,
  patchMenuItem,
  patchMenuItemAvailability,
  patchReorderCategories,
  patchReorderMenuItems,
  postCategory,
  postMenuItem,
} from '../controllers/menu.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireRestaurantAccess } from '../middleware/restaurantAuth.js';
import { validate } from '../middleware/validate.js';
import {
  categoryParamSchema,
  createCategorySchema,
  createMenuItemSchema,
  deleteCategorySchema,
  itemParamSchema,
  listCategoriesSchema,
  listMenuItemsSchema,
  reorderCategoriesSchema,
  reorderMenuItemsSchema,
  updateCatalogProfileSchema,
  updateCategorySchema,
  updateCategoryStatusSchema,
  updateItemAvailabilitySchema,
  updateMenuItemSchema,
} from '../validators/menu.validator.js';

const router = Router({ mergeParams: true });

// Catalog profile (description, cuisines, tags, media, operating hours)
router.patch(
  '/catalog',
  authenticate,
  validate(updateCatalogProfileSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER'],
    blockSuspendedForNonAdmin: true,
  }),
  patchCatalogProfile,
);

// Menu categories (reorder placed before :categoryId)
router.get(
  '/categories',
  authenticate,
  validate(listCategoriesSchema),
  requireRestaurantAccess({ allowedStaffRoles: ['MANAGER', 'MENU_EDITOR', 'ORDER_OPERATOR'] }),
  getCategories,
);

router.post(
  '/categories',
  authenticate,
  validate(createCategorySchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  postCategory,
);

router.patch(
  '/categories/reorder',
  authenticate,
  validate(reorderCategoriesSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  patchReorderCategories,
);

router.patch(
  '/categories/:categoryId',
  authenticate,
  validate(updateCategorySchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  patchCategory,
);

router.patch(
  '/categories/:categoryId/status',
  authenticate,
  validate(updateCategoryStatusSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  patchCategoryStatus,
);

router.delete(
  '/categories/:categoryId',
  authenticate,
  validate(deleteCategorySchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  deleteCategory,
);

// Menu items (reorder placed before :itemId)
router.get(
  '/items',
  authenticate,
  validate(listMenuItemsSchema),
  requireRestaurantAccess({ allowedStaffRoles: ['MANAGER', 'MENU_EDITOR', 'ORDER_OPERATOR'] }),
  getMenuItems,
);

router.post(
  '/items',
  authenticate,
  validate(createMenuItemSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  postMenuItem,
);

router.patch(
  '/items/reorder',
  authenticate,
  validate(reorderMenuItemsSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  patchReorderMenuItems,
);

router.get(
  '/items/:itemId',
  authenticate,
  validate(itemParamSchema),
  requireRestaurantAccess({ allowedStaffRoles: ['MANAGER', 'MENU_EDITOR', 'ORDER_OPERATOR'] }),
  getMenuItem,
);

router.patch(
  '/items/:itemId',
  authenticate,
  validate(updateMenuItemSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  patchMenuItem,
);

router.patch(
  '/items/:itemId/availability',
  authenticate,
  validate(updateItemAvailabilitySchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR', 'ORDER_OPERATOR'],
    blockSuspendedForNonAdmin: true,
  }),
  patchMenuItemAvailability,
);

router.delete(
  '/items/:itemId',
  authenticate,
  validate(itemParamSchema),
  requireRestaurantAccess({
    allowedStaffRoles: ['MANAGER', 'MENU_EDITOR'],
    blockSuspendedForNonAdmin: true,
  }),
  deleteMenuItem,
);

export default router;
