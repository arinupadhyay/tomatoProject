import { ORDER_PRICING_CONFIG } from '../config/pricing.js';
import { AppError } from './AppError.js';
import { assertPaise, percentOfPaise } from './money.js';

export { ORDER_PRICING_CONFIG };

/**
 * Validates latitude [-90, 90] and longitude [-180, 180], distinguishing missing
 * coordinates (null, undefined, empty string) from invalid coordinates (NaN,
 * Infinity, non-numeric, out-of-bounds). Treats (0, 0) as valid.
 */
export function validateCoordinates(lat, lng, label = 'location') {
  if (lat === null || lat === undefined || lng === null || lng === undefined) {
    throw new AppError(`Missing ${label} coordinates.`, 400, 'MISSING_COORDINATES');
  }

  const latStr = typeof lat === 'object' && typeof lat.toString === 'function' ? lat.toString() : String(lat);
  const lngStr = typeof lng === 'object' && typeof lng.toString === 'function' ? lng.toString() : String(lng);

  if (latStr.trim() === '' || lngStr.trim() === '') {
    throw new AppError(`Missing ${label} coordinates.`, 400, 'MISSING_COORDINATES');
  }

  const latNum = Number(latStr);
  const lngNum = Number(lngStr);

  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) {
    throw new AppError(`Invalid non-finite ${label} coordinates.`, 400, 'INVALID_COORDINATES');
  }

  if (latNum < -90 || latNum > 90 || lngNum < -180 || lngNum > 180) {
    throw new AppError(
      `${label} coordinates are out of valid geographic bounds.`,
      400,
      'INVALID_COORDINATES',
    );
  }

  return { lat: latNum, lng: lngNum };
}

/**
 * Computes great-circle distance in integer meters using Haversine formula.
 * Validates both coordinate pairs first so invalid coordinates never produce NaN.
 */
export function computeDistanceMeters(lat1, lng1, lat2, lng2) {
  const origin = validateCoordinates(lat1, lng1, 'restaurant');
  const dest = validateCoordinates(lat2, lng2, 'delivery address');

  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(dest.lat - origin.lat);
  const dLng = toRad(dest.lng - origin.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(origin.lat)) * Math.cos(toRad(dest.lat)) * Math.sin(dLng / 2) ** 2;
  const meters = Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));

  if (!Number.isFinite(meters) || meters < 0) {
    throw new AppError('Unable to compute delivery distance.', 400, 'INVALID_COORDINATES');
  }

  return meters;
}

/**
 * Computes deterministic delivery fee in integer paise from distance in meters.
 * Fails closed on invalid distances or distances beyond maxDeliveryDistanceMeters.
 */
export function computeDeliveryFeePaise(distanceMeters) {
  if (typeof distanceMeters !== 'number' || !Number.isFinite(distanceMeters) || distanceMeters < 0) {
    throw new AppError('Invalid delivery distance.', 400, 'INVALID_COORDINATES');
  }

  if (distanceMeters > ORDER_PRICING_CONFIG.maxDeliveryDistanceMeters) {
    throw new AppError(
      `Delivery address is outside the maximum ${ORDER_PRICING_CONFIG.maxDeliveryDistanceMeters / 1000} km delivery radius.`,
      409,
      'DELIVERY_OUT_OF_RANGE',
    );
  }

  if (distanceMeters <= ORDER_PRICING_CONFIG.freeBaseDistanceMeters) {
    return ORDER_PRICING_CONFIG.baseDeliveryFeePaise;
  }

  const extraMeters = distanceMeters - ORDER_PRICING_CONFIG.freeBaseDistanceMeters;
  const extraKm = Math.ceil(extraMeters / 1000);
  const rawFee = ORDER_PRICING_CONFIG.baseDeliveryFeePaise + extraKm * ORDER_PRICING_CONFIG.extraKmFeePaise;
  const capped = Math.min(rawFee, ORDER_PRICING_CONFIG.maxDeliveryFeePaise);
  return assertPaise(capped, 'deliveryFeePaise');
}

/**
 * Aggregates line-item integer-paise totals with delivery, platform fee, and tax.
 */
export function computeOrderTotalsPaise({ lineItems, distanceMeters }) {
  let subtotalAmountPaise = 0;
  let discountAmountPaise = 0;

  for (const line of lineItems) {
    subtotalAmountPaise += line.unitPricePaise * line.quantity;
    discountAmountPaise += line.unitDiscountPaise * line.quantity;
  }

  assertPaise(subtotalAmountPaise, 'subtotalAmountPaise');
  assertPaise(discountAmountPaise, 'discountAmountPaise');

  const netSubtotalPaise = subtotalAmountPaise - discountAmountPaise;
  assertPaise(netSubtotalPaise, 'netSubtotalPaise');

  const deliveryFeePaise = computeDeliveryFeePaise(distanceMeters);
  const platformFeePaise = ORDER_PRICING_CONFIG.platformFeePaise;
  const taxAmountPaise = percentOfPaise(netSubtotalPaise, ORDER_PRICING_CONFIG.taxPercent);

  const totalAmountPaise = netSubtotalPaise + deliveryFeePaise + platformFeePaise + taxAmountPaise;
  assertPaise(totalAmountPaise, 'totalAmountPaise');

  return {
    subtotalAmountPaise,
    discountAmountPaise,
    netSubtotalPaise,
    deliveryFeePaise,
    platformFeePaise,
    taxAmountPaise,
    totalAmountPaise,
  };
}
