import { z } from 'zod';

export const phoneRegex = /^\+?[1-9]\d{6,14}$/;

export const registerSchema = {
  body: z
    .object({
      email: z.string().trim().email('Valid email is required.').max(255).toLowerCase(),
      phone: z
        .string()
        .trim()
        .regex(phoneRegex, 'Phone must be 7-15 digits (optional leading +).'),
      fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(120),
      password: z
        .string()
        .min(8, 'Password must be at least 8 characters.')
        .max(128, 'Password must not exceed 128 characters.'),
      // Public self-registration is only open for CUSTOMER and RIDER (Delivery Partner).
      // RESTAURANT_OWNER requires verification/admin assignment; ADMIN is never self-registered.
      role: z.enum(['CUSTOMER', 'RIDER']).optional().default('CUSTOMER'),
      vehicleType: z.enum(['BICYCLE', 'SCOOTER', 'MOTORBIKE', 'CAR']).optional(),
      vehicleNumber: z.string().trim().max(32).optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (data.role === 'RIDER' && !data.vehicleType) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['vehicleType'],
          message: 'vehicleType is required when registering as a Delivery Partner (RIDER).',
        });
      }
    }),
};

export const loginSchema = {
  body: z
    .object({
      email: z.string().trim().email().max(255).toLowerCase().optional(),
      phone: z.string().trim().regex(phoneRegex).optional(),
      password: z.string().min(1, 'Password is required.').max(128),
      role: z.enum(['CUSTOMER', 'RIDER', 'RESTAURANT_OWNER', 'ADMIN']).optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (!data.email && !data.phone) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['email'],
          message: 'Either email or phone is required.',
        });
      }
    }),
};

export const refreshSchema = {
  body: z
    .object({
      refreshToken: z.string().trim().min(1, 'refreshToken is required.'),
    })
    .strict(),
};

export const switchRoleSchema = {
  body: z
    .object({
      role: z.enum(['CUSTOMER', 'RIDER', 'RESTAURANT_OWNER', 'ADMIN']),
    })
    .strict(),
};

export const sessionIdParamSchema = {
  params: z.object({
    sessionId: z.string().uuid('sessionId must be a valid UUID.'),
  }),
};
