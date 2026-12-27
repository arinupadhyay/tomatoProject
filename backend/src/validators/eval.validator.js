import { z } from 'zod';

const count = (max) => z.number().int().min(0).max(max);

export const provisionEvalActorsSchema = {
  // Unlike other bodies this one is not strict: an extra field from the evaluator is ignored
  // instead of failing the whole evaluation. Nothing here can name an account, email or role.
  body: z
    .object({
      riders: count(200),
      restaurants: count(50),
      customers: count(200),
      near: z.object({
        // Redis can't locate riders beyond about 85 degrees.
        lat: z.number().min(-85).max(85),
        lng: z.number().min(-180).max(180),
      }),
      rider_capacity: z.number().int().min(1).max(50).default(1),
    })
    .transform(({ rider_capacity: riderCapacity, ...body }) => ({ ...body, riderCapacity })),
};
