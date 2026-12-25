/**
 * Centralized pricing, fee, tax, and delivery-range constants (in integer paise / meters).
 *
 * Production readiness note:
 * Before production launch, the following values should move from static constants
 * into environment variables and/or per-city / per-restaurant database configuration:
 * - baseDeliveryFeePaise, freeBaseDistanceMeters, extraKmFeePaise, maxDeliveryFeePaise
 * - maxDeliveryDistanceMeters (per-city / per-restaurant serviceability radius)
 * - platformFeePaise (per-order platform fee)
 * - taxPercent (jurisdiction / item-category GST rate)
 * - postPrepCancellationFeePaise (configurable cancellation penalty policy)
 */
export const ORDER_PRICING_CONFIG = Object.freeze({
  baseDeliveryFeePaise: 2500, // Rs 25.00 up to 3 km
  freeBaseDistanceMeters: 3000,
  extraKmFeePaise: 500, // Rs 5.00 per commenced km above 3 km
  maxDeliveryFeePaise: 10000, // Rs 100.00 cap
  maxDeliveryDistanceMeters: 15000, // 15 km max serviceable delivery radius
  platformFeePaise: 500, // Rs 5.00
  taxPercent: 5, // 5% GST on net food subtotal
  postPrepCancellationFeePaise: 5000, // Rs 50.00
});
