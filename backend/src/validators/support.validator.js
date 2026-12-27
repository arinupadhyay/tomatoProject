import { z } from 'zod';

export const MAX_SUPPORT_MESSAGE_LENGTH = 500;

/** Also takes `question` and `order_id`, the brief's way of writing names. */
function expandFieldNames(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const { question, order_id: orderId, ...rest } = body;
  return {
    ...rest,
    // If both spellings are sent, the other one stays, so strict() refuses the request.
    ...(question !== undefined && { ['message' in body ? 'question' : 'message']: question }),
    ...(orderId !== undefined && { ['orderId' in body ? 'order_id' : 'orderId']: orderId }),
  };
}

export const askSupportSchema = {
  body: z.preprocess(
    expandFieldNames,
    z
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
  ),
};
