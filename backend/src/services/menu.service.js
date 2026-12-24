import mongoose from 'mongoose';
import { MenuCategory, MenuItem, RestaurantCatalog } from '../models/index.js';
import { AppError } from '../utils/AppError.js';
import { syncRestaurantCatalog } from './catalogSync.service.js';

function assertMongoReady() {
  if (mongoose.connection.readyState !== 1) {
    throw new AppError(
      'Catalog database (MongoDB) is temporarily unavailable.',
      503,
      'MONGODB_UNAVAILABLE',
    );
  }
}

function assertNonNegativeInteger(value, fieldName) {
  if (!Number.isInteger(value) || value < 0) {
    throw new AppError(`${fieldName} must be a non-negative integer (paise).`, 400, 'INVALID_PRICE');
  }
}

function validateItemPricingAndOptionsAtServiceLayer(itemData, existingItem = null) {
  const effectiveBase =
    itemData.basePricePaise !== undefined ? itemData.basePricePaise : existingItem?.basePricePaise;
  const effectiveVariants =
    itemData.variants !== undefined ? itemData.variants : existingItem?.variants;
  const effectiveDiscount =
    itemData.discount !== undefined ? itemData.discount : existingItem?.discount;

  if (itemData.basePricePaise !== undefined) {
    assertNonNegativeInteger(itemData.basePricePaise, 'basePricePaise');
  }

  if (Array.isArray(effectiveVariants)) {
    const seen = new Set();
    let defaults = 0;
    for (const v of effectiveVariants) {
      if (seen.has(v.variantId)) {
        throw new AppError(`Duplicate variantId: ${v.variantId}`, 400, 'DUPLICATE_VARIANT_ID');
      }
      seen.add(v.variantId);
      if (v.isDefault) defaults += 1;
      if (!Number.isInteger(v.priceDeltaPaise)) {
        throw new AppError('Variant priceDeltaPaise must be an integer.', 400, 'INVALID_PRICE');
      }
      if (effectiveBase !== undefined && effectiveBase + v.priceDeltaPaise < 0) {
        throw new AppError(
          `Variant "${v.name}" results in a negative price.`,
          400,
          'INVALID_PRICE',
        );
      }
    }
    if (defaults > 1) {
      throw new AppError('At most one variant may be marked as default.', 400, 'INVALID_VARIANT');
    }
  }

  if (Array.isArray(itemData.customizationGroups)) {
    const seenGroups = new Set();
    for (const g of itemData.customizationGroups) {
      if (seenGroups.has(g.groupId)) {
        throw new AppError(`Duplicate groupId: ${g.groupId}`, 400, 'DUPLICATE_GROUP_ID');
      }
      seenGroups.add(g.groupId);
      const min = g.isRequired ? Math.max(1, g.minSelect ?? 0) : (g.minSelect ?? 0);
      const max = g.maxSelect ?? 1;
      if (max < min || max > (g.options?.length || 0)) {
        throw new AppError(
          `Invalid minSelect/maxSelect bounds on group "${g.name}".`,
          400,
          'INVALID_CUSTOMIZATION_GROUP',
        );
      }
      const seenOpts = new Set();
      for (const opt of g.options || []) {
        if (seenOpts.has(opt.optionId)) {
          throw new AppError(`Duplicate optionId: ${opt.optionId}`, 400, 'DUPLICATE_OPTION_ID');
        }
        seenOpts.add(opt.optionId);
        assertNonNegativeInteger(opt.priceDeltaPaise ?? 0, 'option.priceDeltaPaise');
      }
    }
  }

  if (effectiveDiscount) {
    const { type, value } = effectiveDiscount;
    if (type === 'PERCENT' && (!Number.isInteger(value) || value < 0 || value > 100)) {
      throw new AppError('PERCENT discount must be an integer between 0 and 100.', 400, 'INVALID_DISCOUNT');
    }
    if (type === 'FLAT') {
      assertNonNegativeInteger(value, 'discount.value');
      if (effectiveBase !== undefined && value > effectiveBase) {
        throw new AppError('FLAT discount cannot exceed basePricePaise.', 400, 'INVALID_DISCOUNT');
      }
    }
  }
}

async function requireRestaurantCategory(restaurantId, categoryId) {
  const category = await MenuCategory.findOne({
    _id: categoryId,
    restaurantId,
    isDeleted: false,
  });

  if (!category) {
    throw new AppError(
      'Menu category not found for this restaurant.',
      404,
      'CATEGORY_NOT_FOUND',
    );
  }
  return category;
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

export async function createCategory(restaurantId, data) {
  assertMongoReady();

  const existing = await MenuCategory.findOne({
    restaurantId,
    name: data.name,
    isDeleted: false,
  });
  if (existing) {
    throw new AppError(
      'A category with this name already exists for this restaurant.',
      409,
      'DUPLICATE_CATEGORY_NAME',
    );
  }

  return MenuCategory.create({
    restaurantId,
    name: data.name,
    description: data.description ?? '',
    sortOrder: data.sortOrder ?? 0,
    isActive: data.isActive ?? true,
    isDeleted: false,
  });
}

export async function listCategories(restaurantId, { includeInactive = true } = {}) {
  assertMongoReady();
  const filter = { restaurantId, isDeleted: false };
  if (!includeInactive) {
    filter.isActive = true;
  }
  return MenuCategory.find(filter).sort({ sortOrder: 1, createdAt: 1 }).lean();
}

export async function updateCategory(restaurantId, categoryId, data) {
  assertMongoReady();
  const category = await requireRestaurantCategory(restaurantId, categoryId);

  if (data.name && data.name !== category.name) {
    const dup = await MenuCategory.findOne({
      restaurantId,
      name: data.name,
      isDeleted: false,
      _id: { $ne: category._id },
    });
    if (dup) {
      throw new AppError(
        'A category with this name already exists for this restaurant.',
        409,
        'DUPLICATE_CATEGORY_NAME',
      );
    }
  }

  if (data.name !== undefined) category.name = data.name;
  if (data.description !== undefined) category.description = data.description;
  if (data.sortOrder !== undefined) category.sortOrder = data.sortOrder;

  await category.save();
  return category;
}

export async function setCategoryStatus(restaurantId, categoryId, isActive) {
  assertMongoReady();
  const category = await requireRestaurantCategory(restaurantId, categoryId);
  category.isActive = Boolean(isActive);
  await category.save();
  return category;
}

export async function reorderCategories(restaurantId, orderedCategoryIds) {
  assertMongoReady();
  const uniqueIds = [...new Set(orderedCategoryIds)];
  if (uniqueIds.length !== orderedCategoryIds.length) {
    throw new AppError('Duplicate category IDs in reorder list.', 400, 'DUPLICATE_IDS');
  }

  const count = await MenuCategory.countDocuments({
    _id: { $in: uniqueIds },
    restaurantId,
    isDeleted: false,
  });
  if (count !== uniqueIds.length) {
    throw new AppError(
      'One or more categories do not belong to this restaurant.',
      400,
      'INVALID_CATEGORY_LIST',
    );
  }

  const ops = uniqueIds.map((id, idx) => ({
    updateOne: {
      filter: { _id: id, restaurantId, isDeleted: false },
      update: { $set: { sortOrder: idx } },
    },
  }));

  await MenuCategory.bulkWrite(ops);
  return listCategories(restaurantId);
}

export async function softDeleteCategory(restaurantId, categoryId, { cascade = false } = {}) {
  assertMongoReady();
  const category = await requireRestaurantCategory(restaurantId, categoryId);

  const activeItemsCount = await MenuItem.countDocuments({
    restaurantId,
    categoryId: category._id,
    isDeleted: false,
  });

  if (activeItemsCount > 0 && !cascade) {
    throw new AppError(
      'Category has active menu items. Reassign items first or pass ?cascade=true to soft-delete them.',
      409,
      'CATEGORY_HAS_ACTIVE_ITEMS',
    );
  }

  if (activeItemsCount > 0 && cascade) {
    await MenuItem.updateMany(
      { restaurantId, categoryId: category._id, isDeleted: false },
      { $set: { isDeleted: true, isAvailable: false } },
    );
  }

  category.isDeleted = true;
  category.isActive = false;
  await category.save();
  return { deletedCategoryId: String(category._id), cascadedItemsCount: cascade ? activeItemsCount : 0 };
}

// ---------------------------------------------------------------------------
// Menu Items
// ---------------------------------------------------------------------------

export async function createMenuItem(restaurantId, data) {
  assertMongoReady();
  await requireRestaurantCategory(restaurantId, data.categoryId);
  validateItemPricingAndOptionsAtServiceLayer(data);

  return MenuItem.create({
    restaurantId,
    categoryId: data.categoryId,
    name: data.name,
    description: data.description ?? '',
    imageUrl: data.imageUrl ?? null,
    dietaryType: data.dietaryType ?? 'VEG',
    basePricePaise: data.basePricePaise,
    discount: data.discount ?? { type: 'NONE', value: 0, isActive: false },
    variants: data.variants ?? [],
    customizationGroups: data.customizationGroups ?? [],
    isAvailable: data.isAvailable ?? true,
    sortOrder: data.sortOrder ?? 0,
    isDeleted: false,
  });
}

export async function listMenuItems(restaurantId, { categoryId, onlyAvailable = false } = {}) {
  assertMongoReady();

  // Only list items belonging to non-deleted categories for this restaurant.
  const validCategories = await MenuCategory.find({
    restaurantId,
    isDeleted: false,
  })
    .select('_id')
    .lean();
  const validCategoryIds = validCategories.map((c) => c._id);

  if (categoryId) {
    const matches = validCategoryIds.some((id) => String(id) === String(categoryId));
    if (!matches) {
      throw new AppError('Menu category not found for this restaurant.', 404, 'CATEGORY_NOT_FOUND');
    }
  }

  const filter = {
    restaurantId,
    isDeleted: false,
    categoryId: categoryId ? categoryId : { $in: validCategoryIds },
  };
  if (onlyAvailable) {
    filter.isAvailable = true;
  }

  return MenuItem.find(filter).sort({ sortOrder: 1, createdAt: 1 }).lean();
}

export async function getMenuItemById(restaurantId, itemId) {
  assertMongoReady();
  const item = await MenuItem.findOne({
    _id: itemId,
    restaurantId,
    isDeleted: false,
  }).lean();

  if (!item) {
    throw new AppError('Menu item not found.', 404, 'MENU_ITEM_NOT_FOUND');
  }

  await requireRestaurantCategory(restaurantId, item.categoryId);
  return item;
}

export async function updateMenuItem(restaurantId, itemId, data) {
  assertMongoReady();
  const item = await MenuItem.findOne({
    _id: itemId,
    restaurantId,
    isDeleted: false,
  });

  if (!item) {
    throw new AppError('Menu item not found.', 404, 'MENU_ITEM_NOT_FOUND');
  }

  if (data.categoryId !== undefined) {
    await requireRestaurantCategory(restaurantId, data.categoryId);
    item.categoryId = data.categoryId;
  }

  validateItemPricingAndOptionsAtServiceLayer(data, item);

  if (data.name !== undefined) item.name = data.name;
  if (data.description !== undefined) item.description = data.description;
  if (data.imageUrl !== undefined) item.imageUrl = data.imageUrl;
  if (data.dietaryType !== undefined) item.dietaryType = data.dietaryType;
  if (data.basePricePaise !== undefined) item.basePricePaise = data.basePricePaise;
  if (data.discount !== undefined) item.discount = data.discount;
  if (data.variants !== undefined) item.variants = data.variants;
  if (data.customizationGroups !== undefined) item.customizationGroups = data.customizationGroups;
  if (data.isAvailable !== undefined) item.isAvailable = data.isAvailable;
  if (data.sortOrder !== undefined) item.sortOrder = data.sortOrder;

  await item.save();
  return item;
}

export async function setMenuItemAvailability(restaurantId, itemId, isAvailable) {
  assertMongoReady();
  const item = await MenuItem.findOne({
    _id: itemId,
    restaurantId,
    isDeleted: false,
  });
  if (!item) {
    throw new AppError('Menu item not found.', 404, 'MENU_ITEM_NOT_FOUND');
  }
  await requireRestaurantCategory(restaurantId, item.categoryId);

  item.isAvailable = Boolean(isAvailable);
  await item.save();
  return item;
}

export async function reorderMenuItems(restaurantId, categoryId, orderedItemIds) {
  assertMongoReady();
  await requireRestaurantCategory(restaurantId, categoryId);

  const uniqueIds = [...new Set(orderedItemIds)];
  if (uniqueIds.length !== orderedItemIds.length) {
    throw new AppError('Duplicate item IDs in reorder list.', 400, 'DUPLICATE_IDS');
  }

  const count = await MenuItem.countDocuments({
    _id: { $in: uniqueIds },
    restaurantId,
    categoryId,
    isDeleted: false,
  });
  if (count !== uniqueIds.length) {
    throw new AppError(
      'One or more items do not belong to this restaurant and category.',
      400,
      'INVALID_ITEM_LIST',
    );
  }

  const ops = uniqueIds.map((id, idx) => ({
    updateOne: {
      filter: { _id: id, restaurantId, categoryId, isDeleted: false },
      update: { $set: { sortOrder: idx } },
    },
  }));

  await MenuItem.bulkWrite(ops);
  return listMenuItems(restaurantId, { categoryId });
}

export async function softDeleteMenuItem(restaurantId, itemId) {
  assertMongoReady();
  const item = await MenuItem.findOne({
    _id: itemId,
    restaurantId,
    isDeleted: false,
  });
  if (!item) {
    throw new AppError('Menu item not found.', 404, 'MENU_ITEM_NOT_FOUND');
  }

  item.isDeleted = true;
  item.isAvailable = false;
  await item.save();
  return { deletedItemId: String(item._id) };
}

// ---------------------------------------------------------------------------
// Catalog Profile (Description, Cuisines, Tags, Media, Operating Hours)
// ---------------------------------------------------------------------------

export async function updateRestaurantCatalogProfile(restaurant, data) {
  assertMongoReady();

  // Ensure base discovery/ownership fields are synced from MySQL first.
  await syncRestaurantCatalog(restaurant);

  const updateFields = {};
  if (data.description !== undefined) updateFields.description = data.description;
  if (data.cuisines !== undefined) updateFields.cuisines = data.cuisines;
  if (data.tags !== undefined) updateFields.tags = data.tags;
  if (data.logoUrl !== undefined) updateFields.logoUrl = data.logoUrl;
  if (data.bannerUrl !== undefined) updateFields.bannerUrl = data.bannerUrl;
  if (data.operatingHours !== undefined) updateFields.operatingHours = data.operatingHours;

  return RestaurantCatalog.findOneAndUpdate(
    { restaurantId: restaurant.id },
    { $set: updateFields },
    { new: true },
  ).lean();
}
