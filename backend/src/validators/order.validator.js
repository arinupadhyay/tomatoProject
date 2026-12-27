import { z } from 'zod';
import { MAX_DECIMAL_10_2_PAISE } from '../utils/money.js';
import { ORDER_STATUS, REQUEST_STATUS_ALIASES } from '../utils/orderStateMachine.js';

const OBJECT_ID_REGEX = /^[0-9a-f]{24}$/i;

const orderItemInputSchema = z.object({
  menuItemId: z
    .string()
    .trim()
    .regex(OBJECT_ID_REGEX, 'menuItemId must be a valid 24-character hex ID.'),
  variantId: z.string().trim().min(1).max(64).nullable().optional(),
  selectedOptionIds: z
    .array(z.string().trim().min(1).max(64))
    .max(50)
    .optional()
    .default([]),
  quantity: z.number().int().min(1).max(100),
});

const quoteOrderBody = z.object({
  restaurantId: z.string().uuid('restaurantId must be a valid UUID.'),
  // Left out, the customer's default address is used.
  deliveryAddressId: z.string().uuid('deliveryAddressId must be a valid UUID.').nullable().optional(),
  items: z
    .array(orderItemInputSchema)
    .min(1, 'Order must contain at least one item.')
    .max(50, 'Order cannot exceed 50 line items.'),
  notes: z.string().trim().max(500).nullable().optional(),
});

const SNAKE_CASE_NAMES = {
  restaurant_id: 'restaurantId',
  delivery_address_id: 'deliveryAddressId',
  payment_method: 'paymentMethod',
  menu_item_id: 'menuItemId',
  variant_id: 'variantId',
  selected_option_ids: 'selectedOptionIds',
};

/** Also takes order fields in snake_case, as the internship brief writes names. */
function expandSnakeCase(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const expanded = { ...value };
  for (const [short, name] of Object.entries(SNAKE_CASE_NAMES)) {
    // If both spellings are sent, this API's own one counts.
    if (Object.hasOwn(value, short) && !Object.hasOwn(value, name)) expanded[name] = value[short];
  }
  if (Array.isArray(value.items)) expanded.items = value.items.map(expandSnakeCase);
  return expanded;
}

export const quoteOrderSchema = { body: z.preprocess(expandSnakeCase, quoteOrderBody) };

// Clients may send the legacy NETBANKING spelling; everything past validation uses the
// Prisma PaymentMethod value NET_BANKING.
const paymentMethodSchema = z
  .enum(['UPI', 'CARD', 'NET_BANKING', 'NETBANKING', 'WALLET', 'CASH_ON_DELIVERY'])
  .transform((method) => (method === 'NETBANKING' ? 'NET_BANKING' : method));

export const createOrderSchema = {
  body: z.preprocess(
    expandSnakeCase,
    // The brief's orders are paid through the webhook, so that is what leaving it out means.
    quoteOrderBody.extend({ paymentMethod: paymentMethodSchema.default('UPI') }),
  ),
};

export const listOrdersSchema = {
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    status: z.enum(Object.values(ORDER_STATUS)).optional(),
    restaurantId: z.string().uuid().optional(),
  }),
};

export const orderIdParamSchema = {
  params: z.object({
    id: z.string().uuid('Order ID must be a valid UUID.'),
  }),
};

// Every other status is set by payments, the dispatcher or offer acceptance, never by a request.
const progressStatusSchema = z
  .object({
    status: z.enum([
      ORDER_STATUS.PREPARING,
      ORDER_STATUS.READY_FOR_PICKUP,
      ORDER_STATUS.PICKED_UP,
      ORDER_STATUS.DELIVERED,
    ]),
  })
  .strict();

const rejectStatusSchema = z
  .object({
    status: z.literal(ORDER_STATUS.CANCELLED),
    reason: z
      .string()
      .trim()
      .min(1, 'A reason is required to cancel an order.')
      .max(255, 'The reason must not exceed 255 characters.'),
  })
  .strict();

export const updateOrderStatusSchema = {
  params: orderIdParamSchema.params,
  body: z.preprocess(
    (body) =>
      Object.hasOwn(REQUEST_STATUS_ALIASES, body?.status ?? '')
        ? { ...body, status: REQUEST_STATUS_ALIASES[body.status] }
        : body,
    z.discriminatedUnion('status', [progressStatusSchema, rejectStatusSchema]),
  ),
};

export const cancelOrderSchema = {
  params: orderIdParamSchema.params,
  body: z
    .object({
      reason: z
        .string()
        .trim()
        .min(1, 'Cancellation reason cannot be empty.')
        .max(255)
        .optional()
        .default('Cancellation requested'),
      cancellationFeePaise: z
        .number()
        .int()
        .min(0)
        .max(MAX_DECIMAL_10_2_PAISE)
        .optional(),
    })
    .optional()
    .default({ reason: 'Cancellation requested' }),
};
