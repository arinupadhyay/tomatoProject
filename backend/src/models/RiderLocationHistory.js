import mongoose from 'mongoose';

/**
 * Historical / sampled rider GPS trail stored in MongoDB.
 *
 * Hot-path design:
 * - Latest rider coordinates and GEO nearest-rider queries live in Redis.
 * - MySQL holds durable rider profiles/capacity and never receives 5-second pings.
 * - MongoDB stores historical breadcrumbs for route playback, ETA analysis, and audits.
 */
const riderLocationHistorySchema = new mongoose.Schema(
  {
    // References MySQL rider_profiles.id (UUID).
    riderId: {
      type: String,
      required: true,
      trim: true,
    },
    // Optional reference to MySQL orders.id when carrying an active order.
    orderId: {
      type: String,
      default: null,
      trim: true,
    },
    // GeoJSON Point strictly in [longitude, latitude] order for 2dsphere indexing.
    location: {
      type: {
        type: String,
        enum: ['Point'],
        required: true,
        default: 'Point',
      },
      coordinates: {
        type: [Number],
        required: true,
        validate: {
          validator(coords) {
            return (
              Array.isArray(coords) &&
              coords.length === 2 &&
              coords[0] >= -180 &&
              coords[0] <= 180 &&
              coords[1] >= -90 &&
              coords[1] <= 90
            );
          },
          message: 'location.coordinates must be [longitude, latitude] within valid bounds.',
        },
      },
    },
    heading: {
      type: Number,
      min: 0,
      max: 360,
      default: null,
    },
    speedKmh: {
      type: Number,
      min: 0,
      default: null,
    },
    accuracyMeters: {
      type: Number,
      min: 0,
      default: null,
    },
    // Authoritative UTC timestamp from the ping/ingestion pipeline.
    recordedAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    // Optional TTL timestamp so raw high-volume location history expires automatically.
    expiresAt: {
      type: Date,
      default: null,
    },
  },
  {
    collection: 'rider_location_history',
    versionKey: false,
    timestamps: false,
  },
);

riderLocationHistorySchema.index({ riderId: 1, recordedAt: -1 });
riderLocationHistorySchema.index({ orderId: 1, recordedAt: 1 }, { sparse: true });
riderLocationHistorySchema.index({ location: '2dsphere' });
riderLocationHistorySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RiderLocationHistory =
  mongoose.models.RiderLocationHistory ||
  mongoose.model('RiderLocationHistory', riderLocationHistorySchema);
