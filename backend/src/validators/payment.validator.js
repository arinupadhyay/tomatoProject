import { z } from 'zod';

export const initiatePaymentSchema = {
  body: z.object({
    orderId: z.string().uuid('orderId must be a valid UUID.'),
  }),
};

export const verifyPaymentSchema = {
  body: z.object({
    orderId: z.string().uuid('orderId must be a valid UUID.'),
    providerOrderId: z.string().trim().min(1).max(128),
    providerPaymentId: z.string().trim().min(1).max(128),
    signature: z.string().trim().max(255).optional(),
  }),
};

export const reconcilePaymentParamsSchema = {
  params: z.object({
    paymentId: z.string().uuid('paymentId must be a valid UUID.'),
  }),
};

export const webhookProviderParamsSchema = {
  params: z.object({
    provider: z.string().trim().min(1).max(50),
  }),
};

export const processRefundsSchema = {
  body: z
    .object({
      batchSize: z.number().int().min(1).max(50).optional().default(10),
    })
    .optional()
    .default({ batchSize: 10 }),
};

export const refundIdParamsSchema = {
  params: z.object({
    id: z.string().uuid('RefundRequest ID must be a valid UUID.'),
  }),
};
