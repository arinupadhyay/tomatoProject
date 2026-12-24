import { z } from 'zod';

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const objectIdRegex = /^[0-9a-f]{24}$/i;
const time24hRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

const nonNegativePaiseSchema = z
  .number()
  .int('Price must be an integer in paise.')
  .min(0, 'Price must be non-negative.')
  .max(100_000_000, 'Price exceeds maximum allowed value.');

const signedPaiseDeltaSchema = z
  .number()
  .int('Price adjustment must be an integer in paise.')
  .min(-100_000_000)
  .max(100_000_000);

const variantSchema = z
  .object({
    variantId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    priceDeltaPaise: signedPaiseDeltaSchema.default(0),
    isDefault: z.boolean().optional().default(false),
    isAvailable: z.boolean().optional().default(true),
  })
  .strict();

const customizationOptionSchema = z
  .object({
    optionId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    priceDeltaPaise: nonNegativePaiseSchema.default(0),
    isAvailable: z.boolean().optional().default(true),
  })
  .strict();

const customizationGroupSchema = z
  .object({
    groupId: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
    minSelect: z.number().int().min(0).max(50).default(0),
    maxSelect: z.number().int().min(1).max(50).default(1),
    isRequired: z.boolean().optional().default(false),
    options: z.array(customizationOptionSchema).min(1, 'Customization group must have at least one option.'),
  })
  .strict()
  .superRefine((group, ctx) => {
    if (group.isRequired && group.minSelect < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['minSelect'],
        message: 'Required customization group must have minSelect >= 1.',
      });
    }
    if (group.maxSelect < group.minSelect) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxSelect'],
        message: 'maxSelect must be >= minSelect.',
      });
    }
    if (group.maxSelect > group.options.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['maxSelect'],
        message: 'maxSelect cannot exceed the number of options in the group.',
      });
    }
    const seenIds = new Set();
    for (const opt of group.options) {
      if (seenIds.has(opt.optionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['options'],
          message: `Duplicate optionId "${opt.optionId}" in customization group.`,
        });
        break;
      }
      seenIds.add(opt.optionId);
    }
  });

const discountSchema = z
  .object({
    type: z.enum(['NONE', 'PERCENT', 'FLAT']).default('NONE'),
    value: z.number().int('Discount value must be an integer.').min(0).default(0),
    validFrom: z.string().datetime().nullable().optional(),
    validUntil: z.string().datetime().nullable().optional(),
    isActive: z.boolean().optional().default(false),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.type === 'PERCENT' && d.value > 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: 'Percentage discount must be between 0 and 100.',
      });
    }
    if (d.validFrom && d.validUntil && new Date(d.validUntil) <= new Date(d.validFrom)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['validUntil'],
        message: 'validUntil must be after validFrom.',
      });
    }
  });

function validateVariantsAndGroups(data, ctx, effectiveBasePricePaise) {
  if (Array.isArray(data.variants)) {
    const seenVariants = new Set();
    let defaultCount = 0;
    for (const v of data.variants) {
      if (seenVariants.has(v.variantId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['variants'],
          message: `Duplicate variantId "${v.variantId}".`,
        });
      }
      seenVariants.add(v.variantId);
      if (v.isDefault) defaultCount += 1;
      if (effectiveBasePricePaise !== undefined && effectiveBasePricePaise + v.priceDeltaPaise < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['variants'],
          message: `Variant "${v.name}" produces a negative price.`,
        });
      }
    }
    if (defaultCount > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['variants'],
        message: 'At most one variant can be marked as isDefault.',
      });
    }
  }

  if (Array.isArray(data.customizationGroups)) {
    const seenGroups = new Set();
    for (const g of data.customizationGroups) {
      if (seenGroups.has(g.groupId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['customizationGroups'],
          message: `Duplicate groupId "${g.groupId}".`,
        });
      }
      seenGroups.add(g.groupId);
    }
  }

  if (
    data.discount &&
    data.discount.type === 'FLAT' &&
    effectiveBasePricePaise !== undefined &&
    data.discount.value > effectiveBasePricePaise
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['discount', 'value'],
      message: 'FLAT discount cannot exceed basePricePaise.',
    });
  }
}

export const restaurantParamSchema = {
  params: z.object({
    id: z.string().regex(uuidRegex, 'Invalid restaurant ID.'),
  }),
};

export const listCategoriesSchema = {
  ...restaurantParamSchema,
  query: z
    .object({
      includeInactive: z.enum(['true', 'false']).optional(),
    })
    .strict(),
};

export const listMenuItemsSchema = {
  ...restaurantParamSchema,
  query: z
    .object({
      categoryId: z.string().regex(objectIdRegex, 'Invalid categoryId.').optional(),
      onlyAvailable: z.enum(['true', 'false']).optional(),
    })
    .strict(),
};

export const categoryParamSchema = {
  params: z.object({
    id: z.string().regex(uuidRegex, 'Invalid restaurant ID.'),
    categoryId: z.string().regex(objectIdRegex, 'Invalid category ID.'),
  }),
};

export const itemParamSchema = {
  params: z.object({
    id: z.string().regex(uuidRegex, 'Invalid restaurant ID.'),
    itemId: z.string().regex(objectIdRegex, 'Invalid menu item ID.'),
  }),
};

export const createCategorySchema = {
  ...restaurantParamSchema,
  body: z
    .object({
      name: z.string().trim().min(1).max(100),
      description: z.string().trim().max(300).optional().default(''),
      sortOrder: z.number().int().min(0).max(10000).optional().default(0),
      isActive: z.boolean().optional().default(true),
    })
    .strict(),
};

export const updateCategorySchema = {
  ...categoryParamSchema,
  body: z
    .object({
      name: z.string().trim().min(1).max(100).optional(),
      description: z.string().trim().max(300).optional(),
      sortOrder: z.number().int().min(0).max(10000).optional(),
    })
    .strict()
    .refine((d) => Object.keys(d).length > 0, { message: 'At least one field must be provided.' }),
};

export const updateCategoryStatusSchema = {
  ...categoryParamSchema,
  body: z
    .object({
      isActive: z.boolean(),
    })
    .strict(),
};

export const deleteCategorySchema = {
  ...categoryParamSchema,
  query: z.object({
    cascade: z.enum(['true', 'false']).optional(),
  }),
};

export const reorderCategoriesSchema = {
  ...restaurantParamSchema,
  body: z
    .object({
      orderedCategoryIds: z
        .array(z.string().regex(objectIdRegex, 'Invalid category ID.'))
        .min(1)
        .max(200),
    })
    .strict(),
};

export const createMenuItemSchema = {
  ...restaurantParamSchema,
  body: z
    .object({
      categoryId: z.string().regex(objectIdRegex, 'Invalid categoryId.'),
      name: z.string().trim().min(1).max(140),
      description: z.string().trim().max(500).optional().default(''),
      imageUrl: z.string().trim().url('imageUrl must be a valid URL.').max(500).nullable().optional(),
      dietaryType: z.enum(['VEG', 'NON_VEG', 'EGG', 'VEGAN']).optional().default('VEG'),
      basePricePaise: nonNegativePaiseSchema,
      discount: discountSchema.optional(),
      variants: z.array(variantSchema).max(20).optional().default([]),
      customizationGroups: z.array(customizationGroupSchema).max(20).optional().default([]),
      isAvailable: z.boolean().optional().default(true),
      sortOrder: z.number().int().min(0).max(10000).optional().default(0),
    })
    .strict()
    .superRefine((data, ctx) => {
      validateVariantsAndGroups(data, ctx, data.basePricePaise);
    }),
};

export const updateMenuItemSchema = {
  ...itemParamSchema,
  body: z
    .object({
      categoryId: z.string().regex(objectIdRegex, 'Invalid categoryId.').optional(),
      name: z.string().trim().min(1).max(140).optional(),
      description: z.string().trim().max(500).optional(),
      imageUrl: z.string().trim().url('imageUrl must be a valid URL.').max(500).nullable().optional(),
      dietaryType: z.enum(['VEG', 'NON_VEG', 'EGG', 'VEGAN']).optional(),
      basePricePaise: nonNegativePaiseSchema.optional(),
      discount: discountSchema.optional(),
      variants: z.array(variantSchema).max(20).optional(),
      customizationGroups: z.array(customizationGroupSchema).max(20).optional(),
      isAvailable: z.boolean().optional(),
      sortOrder: z.number().int().min(0).max(10000).optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (Object.keys(data).length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'At least one field must be provided.',
        });
      }
      validateVariantsAndGroups(data, ctx, data.basePricePaise);
    }),
};

export const updateItemAvailabilitySchema = {
  ...itemParamSchema,
  body: z
    .object({
      isAvailable: z.boolean(),
    })
    .strict(),
};

export const reorderMenuItemsSchema = {
  ...restaurantParamSchema,
  body: z
    .object({
      categoryId: z.string().regex(objectIdRegex, 'Invalid categoryId.'),
      orderedItemIds: z
        .array(z.string().regex(objectIdRegex, 'Invalid item ID.'))
        .min(1)
        .max(500),
    })
    .strict(),
};

const operatingHourInputSchema = z
  .object({
    dayOfWeek: z.number().int().min(0).max(6),
    openTime: z.string().regex(time24hRegex, 'openTime must be HH:mm (24h).'),
    closeTime: z.string().regex(time24hRegex, 'closeTime must be HH:mm (24h).'),
    isClosed: z.boolean().optional().default(false),
  })
  .strict();

export const updateCatalogProfileSchema = {
  ...restaurantParamSchema,
  body: z
    .object({
      description: z.string().trim().max(1000).optional(),
      cuisines: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
      tags: z.array(z.string().trim().min(1).max(40)).max(25).optional(),
      logoUrl: z.string().trim().url().max(500).nullable().optional(),
      bannerUrl: z.string().trim().url().max(500).nullable().optional(),
      operatingHours: z.array(operatingHourInputSchema).max(7).optional(),
    })
    .strict()
    .refine((d) => Object.keys(d).length > 0, {
      message: 'At least one catalog field must be provided.',
    }),
};
