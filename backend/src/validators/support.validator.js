import { z } from 'zod';

export const MAX_SUPPORT_MESSAGE_LENGTH = 500;

export const askSupportSchema = {
  body: z
    .object({
      message: z
        .string()
        .trim()
        .min(1, 'Message cannot be empty.')
        .max(
          MAX_SUPPORT_MESSAGE_LENGTH,
          `Message cannot exceed ${MAX_SUPPORT_MESSAGE_LENGTH} characters.`,
        ),
      orderId: z.string().uuid('Order ID must be a valid UUID.').nullable().optional(),
    })
    .strict(),
};
