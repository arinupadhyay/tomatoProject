import { z } from 'zod';

const phoneRegex = /^\+?[1-9]\d{6,14}$/;
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const restaurantIdParamSchema = {
  params: z.object({
    id: z.string().regex(uuidRegex, 'Invalid restaurant ID.'),
  }),
};

export const staffParamsSchema = {
  params: z.object({
    id: z.string().regex(uuidRegex, 'Invalid restaurant ID.'),
    staffId: z.string().regex(uuidRegex, 'Invalid staff ID.'),
  }),
};

export const createRestaurantSchema = {
  body: z
    .object({
      name: z.string().trim().min(2).max(160),
      phone: z.string().trim().regex(phoneRegex, 'Invalid phone number.').optional(),
      addressLine: z.string().trim().min(5).max(255),
      city: z.string().trim().min(2).max(80),
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      avgPrepTimeMin: z.number().int().min(5).max(180).optional().default(20),
    })
    .strict(),
};

export const updateRestaurantProfileSchema = {
  ...restaurantIdParamSchema,
  body: z
    .object({
      name: z.string().trim().min(2).max(160).optional(),
      phone: z.string().trim().regex(phoneRegex, 'Invalid phone number.').nullable().optional(),
      addressLine: z.string().trim().min(5).max(255).optional(),
      city: z.string().trim().min(2).max(80).optional(),
      latitude: z.number().min(-90).max(90).optional(),
      longitude: z.number().min(-180).max(180).optional(),
      avgPrepTimeMin: z.number().int().min(5).max(180).optional(),
    })
    .strict()
    .refine((data) => Object.keys(data).length > 0, {
      message: 'At least one field must be provided for update.',
    }),
};

export const updateRestaurantStatusSchema = {
  ...restaurantIdParamSchema,
  body: z
    .object({
      isOpen: z.boolean().optional(),
      temporaryClosedUntil: z.string().datetime().nullable().optional(),
      closureReason: z.string().trim().max(255).nullable().optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (Object.keys(data).length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'At least one status field must be provided.',
        });
      }
      if (data.temporaryClosedUntil && new Date(data.temporaryClosedUntil).getTime() <= Date.now()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['temporaryClosedUntil'],
          message: 'temporaryClosedUntil must be in the future.',
        });
      }
    }),
};

export const verifyRestaurantSchema = {
  ...restaurantIdParamSchema,
  body: z
    .object({
      action: z.enum(['APPROVE', 'REJECT', 'SUSPEND']),
      rejectionReason: z.string().trim().min(3).max(255).optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if ((data.action === 'REJECT' || data.action === 'SUSPEND') && !data.rejectionReason) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rejectionReason'],
          message: 'rejectionReason is required when rejecting or suspending a restaurant.',
        });
      }
    }),
};

export const assignStaffSchema = {
  ...restaurantIdParamSchema,
  body: z
    .object({
      userId: z.string().regex(uuidRegex, 'Invalid userId.').optional(),
      email: z.string().trim().email().max(255).toLowerCase().optional(),
      staffRole: z.enum(['MANAGER', 'MENU_EDITOR', 'ORDER_OPERATOR']),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (!data.userId && !data.email) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['userId'],
          message: 'Either userId or email is required.',
        });
      }
    }),
};

export const updateStaffSchema = {
  ...staffParamsSchema,
  body: z
    .object({
      staffRole: z.enum(['MANAGER', 'MENU_EDITOR', 'ORDER_OPERATOR']).optional(),
      isActive: z.boolean().optional(),
    })
    .strict()
    .refine((data) => Object.keys(data).length > 0, {
      message: 'Provide staffRole and/or isActive to update.',
    }),
};
