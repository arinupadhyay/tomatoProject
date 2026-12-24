import mongoose from 'mongoose';

const nonNegativeInt = {
  validator: (v) => Number.isInteger(v) && v >= 0,
  message: 'Value must be a non-negative integer (paise).',
};

const integerValidator = {
  validator: Number.isInteger,
  message: 'Value must be an integer (paise).',
};

const variantSchema = new mongoose.Schema(
  {
    variantId: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    // Signed integer delta in paise relative to basePricePaise.
    priceDeltaPaise: { type: Number, required: true, default: 0, validate: integerValidator },
    isDefault: { type: Boolean, default: false },
    isAvailable: { type: Boolean, default: true },
  },
  { _id: false },
);

const customizationOptionSchema = new mongoose.Schema(
  {
    optionId: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    priceDeltaPaise: { type: Number, required: true, default: 0, validate: nonNegativeInt },
    isAvailable: { type: Boolean, default: true },
  },
  { _id: false },
);

const customizationGroupSchema = new mongoose.Schema(
  {
    groupId: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    minSelect: { type: Number, default: 0, min: 0, validate: integerValidator },
    maxSelect: { type: Number, default: 1, min: 1, validate: integerValidator },
    isRequired: { type: Boolean, default: false },
    options: { type: [customizationOptionSchema], default: [] },
  },
  { _id: false },
);

const discountSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['NONE', 'PERCENT', 'FLAT'],
      default: 'NONE',
    },
    // Whole percentage (0-100) when type === 'PERCENT', or integer paise when type === 'FLAT'.
    value: {
      type: Number,
      default: 0,
      min: 0,
      validate: nonNegativeInt,
    },
    validFrom: { type: Date, default: null },
    validUntil: { type: Date, default: null },
    isActive: { type: Boolean, default: false },
  },
  { _id: false },
);

/**
 * Menu items in MongoDB.
 *
 * All monetary amounts (basePricePaise, priceDeltaPaise, FLAT discount) are
 * stored strictly as integer paise — never floating-point.
 * Historical orders in MySQL (OrderItem) store immutable snapshots, so editing
 * or soft-deleting items here never alters past order records.
 */
const menuItemSchema = new mongoose.Schema(
  {
    // References MySQL restaurants.id (UUID).
    restaurantId: {
      type: String,
      required: true,
      trim: true,
    },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'MenuCategory',
      required: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
    },
    description: {
      type: String,
      default: '',
      trim: true,
      maxlength: 500,
    },
    imageUrl: {
      type: String,
      default: null,
      trim: true,
    },
    dietaryType: {
      type: String,
      enum: ['VEG', 'NON_VEG', 'EGG', 'VEGAN'],
      default: 'VEG',
    },
    // Exact price in integer paise (e.g., 19900 = Rs 199.00).
    basePricePaise: {
      type: Number,
      required: true,
      min: 0,
      validate: nonNegativeInt,
    },
    discount: {
      type: discountSchema,
      default: () => ({ type: 'NONE', value: 0, isActive: false }),
      validate: {
        validator(d) {
          if (!d || d.type === 'NONE') return true;
          if (d.type === 'PERCENT') return Number.isInteger(d.value) && d.value >= 0 && d.value <= 100;
          if (d.type === 'FLAT') return Number.isInteger(d.value) && d.value >= 0 && d.value <= this.basePricePaise;
          return false;
        },
        message: 'Invalid discount: PERCENT must be 0-100, FLAT must not exceed basePricePaise.',
      },
    },
    variants: {
      type: [variantSchema],
      default: [],
    },
    customizationGroups: {
      type: [customizationGroupSchema],
      default: [],
    },
    isAvailable: {
      type: Boolean,
      default: true,
    },
    sortOrder: {
      type: Number,
      default: 0,
      validate: integerValidator,
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },
  },
  {
    collection: 'menu_items',
    timestamps: true,
    versionKey: false,
  },
);

menuItemSchema.index({ restaurantId: 1, categoryId: 1, isDeleted: 1, sortOrder: 1 });
menuItemSchema.index({ restaurantId: 1, isAvailable: 1, isDeleted: 1 });

export const MenuItem =
  mongoose.models.MenuItem || mongoose.model('MenuItem', menuItemSchema);
