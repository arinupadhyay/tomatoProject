import { z } from 'zod';
import { ORDER_STATUS } from '../utils/orderStateMachine.js';

const restaurantOrderParams = z.object({
  id: z.string().uuid('Restaurant ID must be a valid UUID.'),
  orderId: z.string().uuid('Order ID must be a valid UUID.'),
});

export const listRestaurantOrdersSchema = {
  params: z.object({
    id: z.string().uuid('Restaurant ID must be a valid UUID.'),
  }),
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    status: z.enum(Object.values(ORDER_STATUS)).optional(),
  }),
};

export const transitionRestaurantOrderSchema = {
  params: restaurantOrderParams,
};

export const rejectRestaurantOrderSchema = {
  params: restaurantOrderParams,
  body: z.object({
    reason: z
      .string()
      .trim()
      .min(1, 'Rejection reason is required.')
      .max(255, 'Rejection reason must not exceed 255 characters.'),
  }),
};
