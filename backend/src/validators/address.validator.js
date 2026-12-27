import { z } from 'zod';
import { phoneRegex } from './auth.validator.js';

const text = (field, min, max) =>
  z
    .string()
    .trim()
    .min(min, `${field} must be at least ${min} character${min === 1 ? '' : 's'}.`)
    .max(max, `${field} must not exceed ${max} characters.`);

// Lengths match the customer_addresses columns. The owner is never part of the body: strict()
// refuses a userId instead of ignoring it.
export const createAddressSchema = {
  body: z
    .object({
      label: text('label', 1, 60),
      recipientName: text('recipientName', 1, 120).nullable().optional(),
      phone: z
        .string()
        .trim()
        .regex(phoneRegex, 'Phone must be 7-15 digits (optional leading +).')
        .nullable()
        .optional(),
      addressLine1: text('addressLine1', 3, 255),
      addressLine2: text('addressLine2', 1, 255).nullable().optional(),
      city: text('city', 2, 80),
      state: text('state', 2, 80),
      postalCode: text('postalCode', 3, 20),
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      isDefault: z.boolean().optional(),
    })
    .strict(),
};
