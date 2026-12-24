import { z } from 'zod';

const objectIdRegex = /^[0-9a-f]{24}$/i;
const slugOrUuidRegex = /^[a-z0-9-]{2,180}$/i;

export const discoverRestaurantsQuerySchema = {
  query: z
    .object({
      q: z.string().trim().min(1).max(80).optional(),
      city: z.string().trim().min(1).max(80).optional(),
      cuisine: z.string().trim().min(1).max(40).optional(),
      openNow: z.enum(['true', 'false']).optional(),
      lat: z.coerce.number().min(-90).max(90).optional(),
      lng: z.coerce.number().min(-180).max(180).optional(),
      radiusKm: z.coerce.number().min(0.5).max(50).optional().default(10),
      sort: z.enum(['relevance', 'distance', 'prepTime', 'name']).optional().default('relevance'),
      page: z.coerce.number().int().min(1).max(1000).optional(),
      limit: z.coerce.number().int().min(1).max(50).optional().default(20),
      cursor: z.string().trim().min(1).max(512).optional(),
    })
    .strict()
    .superRefine((q, ctx) => {
      const hasLat = q.lat !== undefined;
      const hasLng = q.lng !== undefined;
      if (hasLat !== hasLng) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [hasLat ? 'lng' : 'lat'],
          message: 'Both lat and lng must be provided together for geographic discovery.',
        });
      }
      if (q.sort === 'distance' && !hasLat) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['sort'],
          message: 'sort=distance requires lat and lng query parameters.',
        });
      }
      if (q.cursor && q.page !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['page'],
          message: 'Do not supply both page and cursor; use one pagination mode.',
        });
      }
    }),
};

export const publicRestaurantParamSchema = {
  params: z.object({
    slugOrId: z.string().trim().regex(slugOrUuidRegex, 'Invalid restaurant identifier.'),
  }),
};

export const publicMenuQuerySchema = {
  ...publicRestaurantParamSchema,
  query: z
    .object({
      categoryId: z.string().regex(objectIdRegex, 'Invalid categoryId.').optional(),
      dietaryType: z.enum(['VEG', 'NON_VEG', 'EGG', 'VEGAN']).optional(),
      onlyAvailable: z.enum(['true', 'false']).optional(),
    })
    .strict(),
};

export const publicMenuItemParamSchema = {
  params: z.object({
    slugOrId: z.string().trim().regex(slugOrUuidRegex, 'Invalid restaurant identifier.'),
    itemId: z.string().regex(objectIdRegex, 'Invalid menu item ID.'),
  }),
};
