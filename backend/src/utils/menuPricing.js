import { AppError } from './AppError.js';

/**
 * Pure integer-paise pricing and selection validator for MenuItem.
 * Never uses floating-point arithmetic for monetary totals.
 */

export function isDiscountCurrentlyActive(discount, now = new Date()) {
  if (!discount || !discount.isActive || discount.type === 'NONE') {
    return false;
  }
  if (discount.validFrom !== null && discount.validFrom !== undefined) {
    const fromMs = new Date(discount.validFrom).getTime();
    if (Number.isNaN(fromMs) || fromMs > now.getTime()) {
      return false;
    }
  }
  if (discount.validUntil !== null && discount.validUntil !== undefined) {
    const untilMs = new Date(discount.validUntil).getTime();
    if (Number.isNaN(untilMs) || untilMs < now.getTime()) {
      return false;
    }
  }
  return true;
}

export function computeDiscountPaise(grossPaise, discount, now = new Date()) {
  if (!Number.isSafeInteger(grossPaise) || grossPaise < 0) {
    throw new AppError('Invalid gross price in paise.', 400, 'INVALID_PRICE');
  }
  if (!isDiscountCurrentlyActive(discount, now)) {
    return 0;
  }
  if (discount.type === 'PERCENT') {
    if (!Number.isInteger(discount.value) || discount.value < 0 || discount.value > 100) {
      throw new AppError('Percentage discount must be an integer between 0 and 100.', 400, 'INVALID_DISCOUNT');
    }
    // Use BigInt to prevent IEEE-754 precision loss when grossPaise * value > MAX_SAFE_INTEGER.
    return Number((BigInt(grossPaise) * BigInt(discount.value)) / 100n);
  }
  if (discount.type === 'FLAT') {
    if (!Number.isInteger(discount.value) || discount.value < 0) {
      throw new AppError('Flat discount must be a non-negative integer in paise.', 400, 'INVALID_DISCOUNT');
    }
    return Math.min(discount.value, grossPaise);
  }
  return 0;
}

/**
 * Validates selected variant and customization options against an item and
 * returns an exact integer-paise breakdown.
 */
export function calculateMenuItemPrice({
  item,
  variantId = null,
  selectedOptionIds = [],
  quantity = 1,
  now = new Date(),
}) {
  if (!item || item.isDeleted) {
    throw new AppError('Menu item not found.', 404, 'MENU_ITEM_NOT_FOUND');
  }
  if (!item.isAvailable) {
    throw new AppError('Menu item is currently unavailable.', 409, 'MENU_ITEM_UNAVAILABLE');
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    throw new AppError('Quantity must be an integer between 1 and 100.', 400, 'INVALID_QUANTITY');
  }
  if (!Number.isSafeInteger(item.basePricePaise) || item.basePricePaise < 0) {
    throw new AppError('Invalid item base price.', 500, 'INVALID_PRICE');
  }

  // 1. Variant resolution
  const variants = Array.isArray(item.variants) ? item.variants : [];
  let selectedVariant = null;
  let variantDeltaPaise = 0;

  if (variantId !== null && variantId !== undefined) {
    if (typeof variantId !== 'string' || !variantId) {
      throw new AppError('Invalid variantId.', 400, 'INVALID_VARIANT');
    }
    selectedVariant = variants.find((v) => v.variantId === variantId);
    if (!selectedVariant) {
      throw new AppError('Selected variant does not exist on this menu item.', 400, 'INVALID_VARIANT');
    }
    if (!selectedVariant.isAvailable) {
      throw new AppError('Selected variant is currently unavailable.', 409, 'VARIANT_UNAVAILABLE');
    }
    variantDeltaPaise = selectedVariant.priceDeltaPaise;
  } else if (variants.length > 0) {
    selectedVariant = variants.find((v) => v.isDefault && v.isAvailable) || null;
    if (selectedVariant) {
      variantDeltaPaise = selectedVariant.priceDeltaPaise;
    }
  }

  const variantAdjustedPaise = item.basePricePaise + variantDeltaPaise;
  if (!Number.isSafeInteger(variantAdjustedPaise) || variantAdjustedPaise < 0) {
    throw new AppError('Resulting variant price cannot be negative.', 400, 'INVALID_PRICE');
  }

  // 2. Customization selection validation (reject duplicates and unknown/unavailable options)
  if (!Array.isArray(selectedOptionIds)) {
    throw new AppError('selectedOptionIds must be an array.', 400, 'INVALID_CUSTOMIZATIONS');
  }

  const seenOptions = new Set();
  for (const optId of selectedOptionIds) {
    if (typeof optId !== 'string' || !optId) {
      throw new AppError('Invalid customization option ID.', 400, 'INVALID_CUSTOMIZATIONS');
    }
    if (seenOptions.has(optId)) {
      throw new AppError(`Duplicate customization option selected: ${optId}`, 400, 'DUPLICATE_CUSTOMIZATION_OPTION');
    }
    seenOptions.add(optId);
  }

  const groups = Array.isArray(item.customizationGroups) ? item.customizationGroups : [];
  const optionLookup = new Map();
  for (const group of groups) {
    for (const opt of group.options || []) {
      optionLookup.set(opt.optionId, { groupId: group.groupId, option: opt });
    }
  }

  const countByGroup = new Map();
  let customizationsDeltaPaise = 0;

  for (const optId of seenOptions) {
    const match = optionLookup.get(optId);
    if (!match) {
      throw new AppError(`Unknown customization option: ${optId}`, 400, 'INVALID_CUSTOMIZATION_OPTION');
    }
    if (!match.option.isAvailable) {
      throw new AppError(`Customization option is unavailable: ${match.option.name}`, 409, 'CUSTOMIZATION_UNAVAILABLE');
    }
    countByGroup.set(match.groupId, (countByGroup.get(match.groupId) || 0) + 1);
    customizationsDeltaPaise += match.option.priceDeltaPaise;
  }

  for (const group of groups) {
    const selectedCount = countByGroup.get(group.groupId) || 0;
    const minRequired = group.isRequired ? Math.max(1, group.minSelect || 0) : (group.minSelect || 0);
    if (selectedCount < minRequired) {
      throw new AppError(
        `Customization group "${group.name}" requires at least ${minRequired} selection(s).`,
        400,
        'CUSTOMIZATION_MIN_NOT_MET',
      );
    }
    if (selectedCount > group.maxSelect) {
      throw new AppError(
        `Customization group "${group.name}" allows at most ${group.maxSelect} selection(s).`,
        400,
        'CUSTOMIZATION_MAX_EXCEEDED',
      );
    }
  }

  // 3. Gross, discount, and final integer paise totals
  const unitGrossPaise = variantAdjustedPaise + customizationsDeltaPaise;
  const unitDiscountPaise = computeDiscountPaise(unitGrossPaise, item.discount, now);
  const unitFinalPaise = unitGrossPaise - unitDiscountPaise;
  const lineTotalPaise = unitFinalPaise * quantity;

  if (!Number.isSafeInteger(lineTotalPaise) || unitFinalPaise < 0) {
    throw new AppError('Calculated price exceeds safe integer bounds.', 400, 'INVALID_PRICE');
  }

  return {
    basePricePaise: item.basePricePaise,
    variantId: selectedVariant ? selectedVariant.variantId : null,
    variantDeltaPaise,
    customizationsDeltaPaise,
    unitGrossPaise,
    unitDiscountPaise,
    unitFinalPaise,
    quantity,
    lineTotalPaise,
  };
}
