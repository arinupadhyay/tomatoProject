import { getRedisClient } from '../config/redis.js';

/** What changed. The signal carries no order data: listeners read the current state themselves. */
export const TRACKING_SIGNAL = Object.freeze({
  ORDER: 'order', // status, rider or stored route changed in MySQL
  ETA: 'eta', // the live ETA changed in Redis
});

export const orderTrackingChannel = (orderId) => `tracking:order:${orderId}`;

async function publishSignal(orderId, type) {
  const redis = getRedisClient();
  if (!redis || redis.status !== 'ready') {
    return false;
  }
  try {
    await redis.publish(orderTrackingChannel(orderId), JSON.stringify({ type }));
    return true;
  } catch (err) {
    console.warn(`[Tracking] Signal not published: ${err?.message || 'Unknown error'}`);
    return false;
  }
}

/**
 * Tells open tracking streams that an order changed. Call it after the transaction commits.
 * Never throws: a lost signal only delays viewers until their stream's next periodic refresh.
 */
export function publishOrderChange(orderId) {
  return publishSignal(orderId, TRACKING_SIGNAL.ORDER);
}

export function publishEtaChange(orderId) {
  return publishSignal(orderId, TRACKING_SIGNAL.ETA);
}
