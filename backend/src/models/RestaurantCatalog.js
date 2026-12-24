import mongoose from 'mongoose';

const operatingHourSchema = new mongoose.Schema(
  {
    // 0 = Sunday .. 6 = Saturday (UTC / restaurant local day-of-week convention)
    dayOfWeek: {
      type: Number,
      required: true,
      min: 0,
      max: 6,
      validate: {
        validator: Number.isInteger,
        message: 'dayOfWeek must be an integer between 0 and 6.',
      },
    },
    openTime: {
      type: String,
      required: true,
      match: [/^([01]\d|2[0-3]):[0-5]\d$/, 'openTime must be in HH:mm format.'],
    },
    closeTime: {
      type: String,
      required: true,
      match: [/^([01]\d|2[0-3]):[0-5]\d$/, 'closeTime must be in HH:mm format.'],
    },
    isClosed: {
      type: Boolean,
      default: false,
    },
  },
  { _id: false },
);

/**
 * Rich restaurant catalog & discovery projection in MongoDB.
 *
 * MySQL (restaurants table) remains the source of truth for ownership,
 * verificationStatus, isActive, isOpen, and temporary closures.
 * Discovery flags here default to fail-closed (isDiscoverable: false, isOpen: false)
 * and are idempotently synced from MySQL.
 */
const restaurantCatalogSchema = new mongoose.Schema(
  {
    // References MySQL restaurants.id (UUID).
    restaurantId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 1000,
    },
    cuisines: {
      type: [String],
      default: [],
    },
    tags: {
      type: [String],
      default: [],
    },
    logoUrl: {
      type: String,
      default: null,
      trim: true,
    },
    bannerUrl: {
      type: String,
      default: null,
      trim: true,
    },
    city: {
      type: String,
      required: true,
      trim: true,
    },
    // GeoJSON Point strictly in [longitude, latitude] order for 2dsphere discovery.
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
    operatingHours: {
      type: [operatingHourSchema],
      default: [],
    },
    avgPrepTimeMin: {
      type: Number,
      default: 20,
      min: 1,
    },
    // Fail-closed discovery flags synced from authoritative MySQL state.
    verificationStatus: {
      type: String,
      enum: ['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED'],
      default: 'PENDING_REVIEW',
    },
    isDiscoverable: {
      type: Boolean,
      default: false,
    },
    isOpen: {
      type: Boolean,
      default: false,
    },
    temporaryClosedUntil: {
      type: Date,
      default: null,
    },
    mysqlSyncedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    collection: 'restaurant_catalogs',
    timestamps: true,
    versionKey: false,
  },
);

restaurantCatalogSchema.index({ location: '2dsphere' });
restaurantCatalogSchema.index({ isDiscoverable: 1, city: 1, isOpen: 1 });
restaurantCatalogSchema.index({ cuisines: 1 });
restaurantCatalogSchema.index({ name: 'text', cuisines: 'text', tags: 'text' });

export const RestaurantCatalog =
  mongoose.models.RestaurantCatalog ||
  mongoose.model('RestaurantCatalog', restaurantCatalogSchema);
