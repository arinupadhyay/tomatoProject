import mongoose from 'mongoose';

/**
 * Menu categories for a restaurant in MongoDB.
 * Soft-deleted categories remain hidden while preserving historical menu structure.
 */
const menuCategorySchema = new mongoose.Schema(
  {
    // References MySQL restaurants.id (UUID).
    restaurantId: {
      type: String,
      required: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    sortOrder: {
      type: Number,
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: 'sortOrder must be an integer.',
      },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
  },
  {
    collection: 'menu_categories',
    timestamps: true,
    versionKey: false,
  },
);

menuCategorySchema.index({ restaurantId: 1, isDeleted: 1, sortOrder: 1 });
menuCategorySchema.index(
  { restaurantId: 1, name: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } },
);

export const MenuCategory =
  mongoose.models.MenuCategory || mongoose.model('MenuCategory', menuCategorySchema);
