import { z } from 'zod';
import { createAddressSchema } from '../validators/address.validator.js';
import { loginSchema, refreshSchema, registerSchema, switchRoleSchema } from '../validators/auth.validator.js';
import { discoverRestaurantsQuerySchema, publicMenuQuerySchema } from '../validators/discovery.validator.js';
import { delayReportSchema } from '../validators/delay.validator.js';
import { provisionEvalActorsSchema } from '../validators/eval.validator.js';
import {
  cancelOrderSchema,
  createOrderSchema,
  listOrdersSchema,
  quoteOrderSchema,
  updateOrderStatusSchema,
} from '../validators/order.validator.js';
import { initiatePaymentSchema, verifyPaymentSchema } from '../validators/payment.validator.js';
import {
  listRiderOffersSchema,
  rejectOfferSchema,
  updateRiderAvailabilitySchema,
  updateRiderLocationSchema,
} from '../validators/rider.validator.js';
import { askSupportSchema } from '../validators/support.validator.js';
import { ORDER_STATUS, REQUEST_STATUS_ALIASES, toContractStatus } from '../utils/orderStateMachine.js';

/**
 * The OpenAPI document served at /docs. Requests are described by the same Zod schemas that
 * validate them, so the two can't differ. Responses are written by hand.
 *
 * The endpoints for managing restaurants and menus and most of those for admins are left out.
 */

/** What a client sends, as JSON Schema, which OpenAPI 3.1 uses directly. */
function describe(schema) {
  const { $schema, ...jsonSchema } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  // The pattern only repeats what format: uuid already says.
  return JSON.parse(JSON.stringify(jsonSchema), (key, value) => {
    if (value?.format === 'uuid') delete value.pattern;
    return value;
  });
}

const object = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
});
const list = (items) => ({ type: 'array', items });
const string = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const boolean = { type: 'boolean' };
const details = { type: 'object', description: 'The details, described in backend/docs.' };
const ok = object({ status: { const: 'ok' }, data: details });

const order = object({
  id,
  status: {
    enum: [...new Set(Object.values(ORDER_STATUS).map(toContractStatus))],
    description: 'The detailed status is in data.order.status.',
  },
  total: { type: 'number', description: 'In rupees.', example: 291.45 },
  data: details,
});

const json = (schema) => ({ content: { 'application/json': { schema } } });

const ERRORS = {
  400: 'A field is missing or invalid, or refused by the operation.',
  401: 'No valid access token or signature.',
  403: 'The active role may not do this, or it belongs to someone else.',
  404: 'Not found.',
  409: 'Not possible in the current state, or a conflict with another request.',
  503: 'A required database is not available.',
};

/**
 * One operation. `errors` lists the statuses it can answer besides 429, and `roles` who may call
 * it; without roles no token is needed.
 */
function operation({ tag, summary, description, roles, headers = [], query, body, bodyRequired = true, status = 200, response = ok, errors = [] }) {
  const queryParameters = Object.entries(query?.properties ?? {}).map(([name, schema]) => ({
    name,
    in: 'query',
    required: false,
    schema,
  }));
  const allErrors = roles ? [401, 403, ...errors] : errors;
  return {
    tags: [tag],
    summary,
    description: [roles && `Who: ${roles}.`, description].filter(Boolean).join(' ') || undefined,
    security: roles ? [{ bearerAuth: [] }] : [],
    parameters: [...headers, ...queryParameters],
    ...(body && { requestBody: { required: bodyRequired, ...json(body) } }),
    responses: {
      [status]: response.content ? { description: 'Success', ...response } : { description: 'Success', ...json(response) },
      ...Object.fromEntries(
        [...new Set(allErrors)].map((code) => [
          code,
          { description: ERRORS[code], ...json({ $ref: '#/components/schemas/Error' }) },
        ]),
      ),
      429: { $ref: '#/components/responses/RateLimited' },
    },
  };
}

const statusBody = describe(updateOrderStatusSchema.body);
statusBody.oneOf[0].properties.status.enum.unshift(...Object.keys(REQUEST_STATUS_ALIASES));

const EVENT_STREAM = {
  'text/event-stream': {
    schema: {
      type: 'string',
      description: 'Events: snapshot, status, location, eta, heartbeat and end. The data of each is JSON.',
    },
  },
};

const actor = object({ id, token: string });

const paths = {
  '/api/orders': {
    post: operation({
      tag: 'Orders',
      summary: 'Place an order',
      roles: 'customer',
      description:
        'Repeating a request with the same Idempotency-Key returns the same order. Online payments keep the order waiting until the payment webhook arrives. Without deliveryAddressId the default address is used, and without paymentMethod UPI. The menu item IDs of a restaurant are at /api/discover/restaurants/{slugOrId}/menu. Names in snake_case, such as restaurant_id, also work.',
      headers: [
        { name: 'Idempotency-Key', in: 'header', required: true, schema: string, description: 'new for each order, the same for a retry' },
      ],
      body: describe(createOrderSchema.body),
      status: 201,
      response: order,
      errors: [400, 404, 409, 503],
    }),
    get: operation({
      tag: 'Orders',
      summary: 'List orders',
      roles: 'customer, restaurant or admin',
      query: describe(listOrdersSchema.query),
      errors: [400],
    }),
  },
  '/api/orders/quote': {
    post: operation({
      tag: 'Orders',
      summary: 'Price an order without placing it',
      roles: 'customer',
      body: describe(quoteOrderSchema.body),
      errors: [400, 404, 409, 503],
    }),
  },
  '/api/orders/{id}': {
    get: operation({
      tag: 'Orders',
      summary: 'Read an order',
      roles: 'its customer, restaurant, assigned rider, or an admin',
      response: order,
      errors: [400, 404],
    }),
  },
  '/api/orders/{id}/status': {
    post: operation({
      tag: 'Orders',
      summary: 'Move an order to its next status',
      roles: 'its restaurant (ACCEPTED, READY, CANCELLED), its assigned rider (PICKED_UP, DELIVERED), or an admin',
      description: 'Repeating the current step changes nothing. Skipped and backward steps get 409.',
      body: statusBody,
      response: order,
      errors: [400, 404, 409],
    }),
  },
  '/api/orders/{id}/cancel': {
    post: operation({
      tag: 'Orders',
      summary: 'Cancel an order',
      roles: 'its customer, restaurant, or an admin',
      body: describe(cancelOrderSchema.body),
      bodyRequired: false,
      response: order,
      errors: [400, 404, 409],
    }),
  },
  '/api/orders/{id}/track': {
    get: operation({
      tag: 'Orders',
      summary: 'Follow an order: status, rider position and ETA',
      roles: 'its customer, restaurant, assigned rider, or an admin',
      description: 'With "Accept: text/event-stream" it stays open and sends live events. Otherwise it answers once with JSON.',
      response: { content: { ...EVENT_STREAM, ...json(ok).content } },
      errors: [400, 404],
    }),
  },
  '/api/orders/{id}/track/stream': {
    get: operation({
      tag: 'Orders',
      summary: 'The same live events, whatever the Accept header says',
      roles: 'its customer, restaurant, assigned rider, or an admin',
      response: { content: EVENT_STREAM },
      errors: [400, 404],
    }),
  },
  '/api/riders/{id}/location': {
    post: operation({
      tag: 'Riders',
      summary: 'Send a position',
      roles: 'the rider themselves',
      description: 'A rider who sends none for 60 seconds is offline and gets no offers. Speed is in km/h. The position may also be sent as lat and lng.',
      body: describe(updateRiderLocationSchema.body),
      errors: [400, 404, 503],
    }),
  },
  '/api/riders/{id}/availability': {
    patch: operation({
      tag: 'Riders',
      summary: 'Start or stop working',
      roles: 'the rider themselves',
      body: describe(updateRiderAvailabilitySchema.body),
      errors: [400, 404, 409],
    }),
  },
  '/api/riders/{id}/offers': {
    get: operation({
      tag: 'Riders',
      summary: 'List delivery offers, by default the open ones',
      roles: 'the rider themselves',
      query: describe(listRiderOffersSchema.query),
      response: object({
        status: { const: 'ok' },
        offers: list(object({ offer_id: id, order_id: id })),
        data: details,
      }),
      errors: [400, 404],
    }),
  },
  '/api/riders/{id}/offers/{offerId}/accept': {
    post: operation({
      tag: 'Riders',
      summary: 'Accept an offer',
      roles: 'the rider themselves',
      description: 'Possible for 30 seconds. Afterwards, or if the order has another rider, the answer is 409.',
      errors: [400, 404, 409],
    }),
  },
  '/api/riders/{id}/offers/{offerId}/reject': {
    post: operation({
      tag: 'Riders',
      summary: 'Reject an offer',
      roles: 'the rider themselves',
      body: describe(rejectOfferSchema.body),
      bodyRequired: false,
      errors: [400, 404, 409],
    }),
  },
  '/api/payments/webhook': {
    post: operation({
      tag: 'Payments',
      summary: 'Payment event from the provider',
      description:
        'Signed instead of authenticated. An event ID is applied once: a repeated one with a fresh signature gets 200 and "replayed": true. A forged or old one gets 401.',
      headers: [
        {
          name: 'X-Signature',
          in: 'header',
          required: true,
          schema: string,
          description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
        },
      ],
      body: object({
        id: string,
        type: { type: 'string', example: 'payment.succeeded' },
        data: object({
          order_id: id,
          amount: { type: 'number', description: "The order's total, in rupees or paise." },
        }),
      }),
      response: object({ status: { const: 'ok' }, replayed: boolean, data: details }),
      errors: [400, 401, 404, 409, 503],
    }),
  },
  '/api/payments/initiate': {
    post: operation({
      tag: 'Payments',
      summary: 'Start an online payment',
      roles: 'customer',
      body: describe(initiatePaymentSchema.body),
      errors: [400, 404, 409],
    }),
  },
  '/api/payments/verify': {
    post: operation({
      tag: 'Payments',
      summary: 'Confirm a payment from the checkout',
      roles: 'customer',
      body: describe(verifyPaymentSchema.body),
      errors: [400, 404, 409],
    }),
  },
  '/api/eval/actors': {
    post: operation({
      tag: 'Evaluation',
      summary: 'Get ready-made riders, restaurants and customers near a place',
      description: 'Only while EVAL_MODE_ENABLED=true. Otherwise the answer is 404.',
      body: describe(provisionEvalActorsSchema.body),
      response: object({
        status: { const: 'ok' },
        riders: list(object({ ...actor.properties, capacity: { type: 'integer' } })),
        restaurants: list(actor),
        customers: list(actor),
        data: details,
      }),
      errors: [400, 401, 404, 409, 503],
    }),
  },
  '/api/support/ask': {
    post: operation({
      tag: 'Support',
      summary: 'Ask about an order, a delay, a payment or a refund',
      roles: 'customer',
      description: 'Every fact comes from a read-only tool call, listed in toolCalls. The fields may also be sent as question and order_id.',
      body: describe(askSupportSchema.body),
      errors: [400, 404],
    }),
  },
  '/api/admin/delays': {
    get: operation({
      tag: 'Support',
      summary: 'Late orders, classified by the step that held them up',
      roles: 'admin',
      query: describe(delayReportSchema.query),
      errors: [400],
    }),
  },
  '/api/addresses': {
    get: operation({ tag: 'Addresses', summary: 'List your delivery addresses', roles: 'customer' }),
    post: operation({
      tag: 'Addresses',
      summary: 'Save a delivery address',
      roles: 'customer',
      body: describe(createAddressSchema.body),
      status: 201,
      errors: [400, 409],
    }),
  },
  '/api/discover/restaurants': {
    get: operation({
      tag: 'Restaurants',
      summary: 'Find restaurants',
      query: describe(discoverRestaurantsQuerySchema.query),
      errors: [400, 503],
    }),
  },
  '/api/discover/restaurants/{slugOrId}': {
    get: operation({ tag: 'Restaurants', summary: 'Read a restaurant', errors: [400, 404, 503] }),
  },
  '/api/discover/restaurants/{slugOrId}/menu': {
    get: operation({
      tag: 'Restaurants',
      summary: 'Read a menu',
      query: describe(publicMenuQuerySchema.query),
      errors: [400, 404, 503],
    }),
  },
  '/api/auth/register': {
    post: operation({
      tag: 'Accounts',
      summary: 'Register as a customer or rider',
      body: describe(registerSchema.body),
      status: 201,
      errors: [400, 409, 503],
    }),
  },
  '/api/auth/login': {
    post: operation({
      tag: 'Accounts',
      summary: 'Sign in with an email address or phone number',
      body: describe(loginSchema.body),
      errors: [400, 401, 403, 503],
    }),
  },
  '/api/auth/refresh': {
    post: operation({
      tag: 'Accounts',
      summary: 'Get a new access token',
      body: describe(refreshSchema.body),
      errors: [400, 401, 503],
    }),
  },
  '/api/auth/switch-role': {
    post: operation({
      tag: 'Accounts',
      summary: 'Change the active role',
      roles: 'anyone signed in, for a role they have',
      body: describe(switchRoleSchema.body),
      errors: [400],
    }),
  },
  '/api/auth/me': {
    get: operation({ tag: 'Accounts', summary: 'Read your account', roles: 'anyone signed in' }),
  },
  '/api/auth/logout': {
    post: operation({
      tag: 'Accounts',
      summary: 'Sign out',
      roles: 'anyone signed in',
      response: object({ status: { const: 'ok' }, message: string }),
    }),
  },
  '/api/health': {
    get: operation({
      tag: 'Health',
      summary: 'Server and database status',
      response: object({ status: { const: 'ok' }, databases: { type: 'object' }, redis: string }),
    }),
  },
};

for (const [path, operations] of Object.entries(paths)) {
  const pathParameters = [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema: name === 'slugOrId' ? string : id,
  }));
  for (const item of Object.values(operations)) item.parameters.unshift(...pathParameters);
}

export const openApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato API',
    version: '0.1.0',
    description:
      'Food delivery backend: orders, dispatch to riders, live tracking, payments and support. The endpoints for managing restaurants and menus and most of those for admins are not listed.',
  },
  servers: [{ url: '/' }],
  paths,
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { Error: object({ status: { const: 'error' }, code: string, message: string }) },
    responses: {
      RateLimited: {
        description: 'Too many requests. Retry-After says how many seconds to wait.',
        headers: { 'Retry-After': { schema: { type: 'integer' } } },
        ...json({ $ref: '#/components/schemas/Error' }),
      },
    },
  },
};
