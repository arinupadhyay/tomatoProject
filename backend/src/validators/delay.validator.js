import { z } from 'zod';
import { DELAY_REASON } from '../utils/deliveryDelay.js';

export const delayReportSchema = {
  query: z.object({
    state: z.enum(['OPEN', 'DELIVERED']).default('OPEN'),
    // Only for DELIVERED: how far back to look.
    hours: z.coerce.number().int().min(1).max(168).default(24),
    reason: z.enum(Object.values(DELAY_REASON)).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
};
