import mongoose from 'mongoose';

/**
 * Append-only order event timeline stored in MongoDB.
 *
 * Keeps non-authoritative event/tracking history (status transitions, dispatch
 * attempts, ETA updates) out of transactional MySQL tables without duplicating
 * authoritative pricing, items, or payment records.
 */
const orderEventSchema = new mongoose.Schema(
  {
    // References MySQL orders.id (UUID).
    orderId: {
      type: String,
      required: true,
      trim: true,
    },
    // Example values: ORDER_CREATED, RIDER_OFFER_SENT, RIDER_OFFER_EXPIRED,
    // RIDER_ASSIGNED, ETA_UPDATED, ORDER_PICKED_UP, ORDER_DELIVERED
    eventType: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      default: null,
      trim: true,
    },
    actorType: {
      type: String,
      enum: ['CUSTOMER', 'RIDER', 'RESTAURANT', 'SYSTEM', 'ADMIN', 'PAYMENT_PROVIDER'],
      required: true,
      default: 'SYSTEM',
    },
    actorId: {
      type: String,
      default: null,
      trim: true,
    },
    // Small contextual metadata (e.g., offerId, etaSeconds, distanceMeters).
    // Do not duplicate authoritative MySQL money/payment/order-item records here.
    payload: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    occurredAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    collection: 'order_events',
    versionKey: false,
    timestamps: false,
  },
);

orderEventSchema.index({ orderId: 1, occurredAt: 1 });
orderEventSchema.index({ eventType: 1, occurredAt: -1 });

export const OrderEvent =
  mongoose.models.OrderEvent || mongoose.model('OrderEvent', orderEventSchema);
