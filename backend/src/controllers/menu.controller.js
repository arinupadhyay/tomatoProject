import {
  createCategory,
  createMenuItem,
  getMenuItemById,
  listCategories,
  listMenuItems,
  reorderCategories,
  reorderMenuItems,
  setCategoryStatus,
  setMenuItemAvailability,
  softDeleteCategory,
  softDeleteMenuItem,
  updateCategory,
  updateMenuItem,
  updateRestaurantCatalogProfile,
} from '../services/menu.service.js';

export async function postCategory(req, res) {
  const category = await createCategory(req.restaurant.id, req.body);
  res.status(201).json({ status: 'ok', data: { category } });
}

export async function getCategories(req, res) {
  const includeInactive = req.query.includeInactive !== 'false';
  const categories = await listCategories(req.restaurant.id, { includeInactive });
  res.status(200).json({ status: 'ok', data: { categories } });
}

export async function patchCategory(req, res) {
  const category = await updateCategory(
    req.restaurant.id,
    req.validated.params.categoryId,
    req.body,
  );
  res.status(200).json({ status: 'ok', data: { category } });
}

export async function patchCategoryStatus(req, res) {
  const category = await setCategoryStatus(
    req.restaurant.id,
    req.validated.params.categoryId,
    req.body.isActive,
  );
  res.status(200).json({ status: 'ok', data: { category } });
}

export async function patchReorderCategories(req, res) {
  const categories = await reorderCategories(req.restaurant.id, req.body.orderedCategoryIds);
  res.status(200).json({ status: 'ok', data: { categories } });
}

export async function deleteCategory(req, res) {
  const cascade = req.validated.query?.cascade === 'true';
  const result = await softDeleteCategory(
    req.restaurant.id,
    req.validated.params.categoryId,
    { cascade },
  );
  res.status(200).json({ status: 'ok', data: result });
}

export async function postMenuItem(req, res) {
  const item = await createMenuItem(req.restaurant.id, req.body);
  res.status(201).json({ status: 'ok', data: { item } });
}

export async function getMenuItems(req, res) {
  const items = await listMenuItems(req.restaurant.id, {
    categoryId: req.query.categoryId,
    onlyAvailable: req.query.onlyAvailable === 'true',
  });
  res.status(200).json({ status: 'ok', data: { items } });
}

export async function getMenuItem(req, res) {
  const item = await getMenuItemById(req.restaurant.id, req.validated.params.itemId);
  res.status(200).json({ status: 'ok', data: { item } });
}

export async function patchMenuItem(req, res) {
  const item = await updateMenuItem(
    req.restaurant.id,
    req.validated.params.itemId,
    req.body,
  );
  res.status(200).json({ status: 'ok', data: { item } });
}

export async function patchMenuItemAvailability(req, res) {
  const item = await setMenuItemAvailability(
    req.restaurant.id,
    req.validated.params.itemId,
    req.body.isAvailable,
  );
  res.status(200).json({ status: 'ok', data: { item } });
}

export async function patchReorderMenuItems(req, res) {
  const items = await reorderMenuItems(
    req.restaurant.id,
    req.body.categoryId,
    req.body.orderedItemIds,
  );
  res.status(200).json({ status: 'ok', data: { items } });
}

export async function deleteMenuItem(req, res) {
  const result = await softDeleteMenuItem(req.restaurant.id, req.validated.params.itemId);
  res.status(200).json({ status: 'ok', data: result });
}

export async function patchCatalogProfile(req, res) {
  const catalog = await updateRestaurantCatalogProfile(req.restaurant, req.body);
  res.status(200).json({ status: 'ok', data: { catalog } });
}
