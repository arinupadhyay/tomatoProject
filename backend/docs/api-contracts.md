# Order status, rider offers, order access, payment webhook and evaluation actors

All paths start with `/api`. Successful responses are `{ "status": "ok", "data": ... }`, except where the internship brief asks for its own fields at the top level. Those are listed next, and `data` is still there with the details. Errors are `{ "status": "error", "code": "...", "message": "..." }`. Except for the webhook and the evaluation endpoint, every request needs `Authorization: Bearer <accessToken>`, and the token's active role decides what is allowed.

Any endpoint can also answer 400 `VALIDATION_ERROR`, 401 for a missing or invalid session, and 429 `RATE_LIMITED` (`API_RATE_LIMIT_PER_MIN` requests per minute per IP address, 6,000 by default). `POST /api/auth/register`, `/login` and `/refresh` also share a stricter limit of 20 requests per 15 minutes per IP address. The tokens from `POST /api/eval/actors` don't count towards it, but refreshing them does. A 429 has a `Retry-After` header with the seconds to wait.

A running server describes all of these requests at `/docs`, and as an OpenAPI 3.1 document at `/docs/openapi.json`.

## The brief's contract

| Request | Top-level fields |
| --- | --- |
| `POST /api/eval/actors` | `riders` (`id`, `token`, `capacity`), `restaurants` (`id`, `token`), `customers` (`id`, `token`) |
| `GET /api/riders/:id/offers` | `offers` (`offer_id`, `order_id`) |
| `POST /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status`, `POST /api/orders/:id/cancel` | `id`, `status`, `total` |

For orders, the top-level `status` uses the brief's names instead of `"ok"`. `data.order.status` keeps the detailed one:

| Top level | `data.order.status` |
| --- | --- |
| `PLACED` | `PENDING_PAYMENT`, `CONFIRMED` (paid, or cash on delivery) |
| `ACCEPTED` | `PREPARING` |
| `READY` | `READY_FOR_PICKUP`, `SEARCHING_RIDER`, `RIDER_ASSIGNED` |
| `PICKED_UP` | `PICKED_UP`, `OUT_FOR_DELIVERY` |
| `DELIVERED`, `CANCELLED`, `FAILED` | The same |

`total` is a number in rupees, such as `291.45`. The brief doesn't say which type or unit it expects.

`GET /api/orders/:id/track` answers with server-sent events if the request has `Accept: text/event-stream`, as `EventSource` clients send, and with JSON otherwise. `GET /api/orders/:id/track/stream` always streams.

`npm run test:evaluator-contract` sends the brief's requests literally to a server started with `NODE_ENV=staging`.

## POST /api/orders

Customers only, with an `Idempotency-Key` header. The brief doesn't show the body, so its fields are this project's own:

| Field | Required | Meaning |
| --- | --- | --- |
| `restaurantId` | yes | |
| `items` | yes | 1 to 50 of `{ "menuItemId", "quantity" }`, optionally with `variantId` and `selectedOptionIds`. `GET /api/discover/restaurants/:id/menu` lists the menu items |
| `deliveryAddressId` | no | One of the customer's addresses. Without it, their default one. Evaluation customers have one |
| `paymentMethod` | no | `UPI` if left out. Also `CARD`, `NET_BANKING`, `WALLET` and `CASH_ON_DELIVERY` |
| `notes` | no | Up to 500 characters |

The names also work in snake_case, as the brief writes its own: `{"restaurant_id": "...", "items": [{"menu_item_id": "...", "quantity": 1}]}` is a complete order. If both spellings are sent, the first one in the table counts.

A new order gets 201. Repeating the request with the same key returns the same order with `"replayed": true`; a different body with that key gets 409 `IDEMPOTENCY_KEY_MISMATCH`.

## POST /api/orders/:id/status

Moves an order one step forward. It runs the same operations as `/api/restaurants/:id/orders/:orderId/accept`, `/ready` and `/reject`, which still work.

| Active role | Who exactly | `status` | Order must be |
| --- | --- | --- | --- |
| `RESTAURANT_OWNER` | The restaurant's owner, or its active `MANAGER` or `ORDER_OPERATOR` staff | `PREPARING` | `CONFIRMED` |
| | | `READY_FOR_PICKUP` | `PREPARING` |
| | | `CANCELLED`, with a `reason` | `CONFIRMED`, `PREPARING` or `READY_FOR_PICKUP` |
| `ADMIN` | Any admin | The same as a restaurant | |
| `RIDER` | The rider the order is assigned to | `PICKED_UP` | `RIDER_ASSIGNED` |
| | | `DELIVERED` | `PICKED_UP` |

`ACCEPTED` and `READY`, the brief's names, are accepted for `PREPARING` and `READY_FOR_PICKUP`.

Customers can't use it. They cancel with `POST /api/orders/:id/cancel`. The other statuses can't be requested: `CONFIRMED` follows payment, `SEARCHING_RIDER` comes from the dispatcher and `RIDER_ASSIGNED` from accepting an offer.

```bash
curl -X POST http://localhost:5000/api/orders/$ORDER_ID/status \
  -H "Authorization: Bearer $OWNER_TOKEN" -H "Content-Type: application/json" \
  -d '{"status": "PREPARING"}'
```

```json
{ "id": "7f0c...", "status": "ACCEPTED", "total": 291.45, "data": { "alreadyApplied": false, "order": { "id": "7f0c...", "status": "PREPARING" } } }
```

The order is shortened here. Riders also get `assignment`. A restaurant cancellation also has `refundRequest`, which is `null` if nothing has to be refunded.

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Unknown status, unknown field, or `CANCELLED` without a reason |
| 403 | `FORBIDDEN` | The role can't set this status, or the order belongs to another restaurant |
| 403 | `RESTAURANT_SUSPENDED` | The restaurant is suspended. Admins are not blocked |
| 404 | `ORDER_NOT_FOUND`, `DELIVERY_NOT_FOUND` | No such order, or not this rider's delivery |
| 409 | `INVALID_ORDER_TRANSITION`, `CANCELLATION_NOT_ALLOWED`, `ORDER_ALREADY_TERMINAL`, `ASSIGNMENT_NOT_ACTIVE` | The step is skipped, backward or no longer possible. Unpaid orders end here too |

**Retries and concurrency.** Each step locks the order row, so simultaneous requests run one after the other and a step is applied once. Repeating a step while the order still has that status returns 200 with `"alreadyApplied": true` and has no side effects. If the order has moved on in the meantime, for example from `READY_FOR_PICKUP` to `SEARCHING_RIDER`, the repeat gets 409 and also changes nothing.

## GET /api/riders/:id/offers

Riders only, and only with their own rider ID. Everyone else, admins included, gets 403.

| Query | Default | Values |
| --- | --- | --- |
| `status` | `PENDING` | `PENDING` (open offers), `ACCEPTED`, `REJECTED`, `EXPIRED`, `CANCELLED` (withdrawn), `ALL` |
| `page` | `1` | From 1 |
| `limit` | `20` | 1 to 50 |

```json
{
  "status": "ok",
  "offers": [{ "offer_id": "0b5e...", "order_id": "7f0c..." }],
  "data": {
    "offers": [
      {
        "id": "0b5e...",
        "orderId": "7f0c...",
        "orderNumber": "TM-MJN2K1-A1B2C3",
        "status": "PENDING",
        "isActionable": true,
        "distanceMeters": 640,
        "offeredAt": "2026-12-26T15:15:00.000Z",
        "expiresAt": "2026-12-26T15:15:30.000Z",
        "respondedAt": null,
        "pickup": { "id": "51aa...", "name": "Spice Hub", "phone": null, "addressLine": "1 MG Road", "city": "Bengaluru", "latitude": 12.9716, "longitude": 77.5946 }
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
  }
}
```

An offer whose time is up is reported as `EXPIRED` at once, even if the worker hasn't closed it yet. Only offers with `isActionable: true` can still be accepted. The delivery address is not included; the rider gets it after accepting. Errors: 403 `FORBIDDEN` and 404 `NOT_FOUND` for an unknown rider ID.

## GET /api/orders/:id

| Active role | Can read |
| --- | --- |
| `CUSTOMER` | Their own orders |
| `RESTAURANT_OWNER` | Orders of a restaurant they own, or where they are active `MANAGER` or `ORDER_OPERATOR` staff |
| `RIDER` | The order they are delivering now |
| `ADMIN` | Every order |

A rider's access starts when they accept the offer and ends when the delivery is finished, cancelled or given to someone else. An open offer gives no access. `GET /api/orders/:id/track` is more generous, as before: the last assigned rider can still open it after the delivery.

Riders get what the delivery needs: `pickup`, `dropoff` (the full address, position and `phone`), `notes`, `items`, `totalAmount`, the `payment` method and status, and their `assignment`. Account IDs, payment references, refunds and history are left out.

`dropoff.phone` is the number saved with the delivery address, or `null` if it has none. The customer's account number is never used instead. Only the rider who has the active assignment gets it, from here, from accepting the offer and from `PICKED_UP`. It is `null` in the answer to `DELIVERED`, and it is not in offers, tracking, or what restaurants and admins read.

Errors: 403 `FORBIDDEN`, 404 `ORDER_NOT_FOUND`. Riders get 403 for unknown orders too, so they can't find out which IDs exist.

## POST /api/payments/webhook

For the payment provider set in `PAYMENT_PROVIDER`. There is no login. Every request needs this header:

```text
X-Signature: t=UNIX_TIMESTAMP,v1=HEX_HMAC
```

- `t` is the current Unix time in seconds.
- `v1` is the hex HMAC-SHA256 of `t`, a dot and the exact request body, with `PAYMENT_WEBHOOK_SECRET` as the key: `HMAC(secret, "<t>.<raw body>")`.

The body is the brief's:

```json
{ "id": "evt_1", "type": "payment.succeeded", "data": { "order_id": "<order ID>", "amount": 291.45 } }
```

`data.order_id` is the `id` of our order. The customer doesn't have to call `POST /api/payments/initiate` first. The brief doesn't give the unit of `amount`, so it may be the order's total in rupees (`291.45`) or in paise (`29145`). Any other amount is refused, and a missing one is not checked.

```bash
BODY='{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"'$ORDER_ID'","amount":'$TOTAL'}}'
T=$(date +%s)
V1=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac "$PAYMENT_WEBHOOK_SECRET" | sed 's/^.* //')
curl -X POST http://localhost:5000/api/payments/webhook \
  -H "Content-Type: application/json" -H "X-Signature: t=$T,v1=$V1" -d "$BODY"
```

```json
{
  "status": "ok",
  "replayed": false,
  "data": { "isSimulated": true, "eventId": "evt_1", "eventType": "payment.succeeded", "ignored": false, "order": { "status": "CONFIRMED" }, "payment": { "status": "CAPTURED" } }
}
```

This project's own form also works, and names the payment by its gateway references: `{"eventId", "eventType", "providerOrderId", "providerPaymentId", "amountPaise", "currency"}`.

`payment.succeeded`, `payment.captured` and `payment.authorized` confirm an order that is waiting for payment. `payment.failed` marks the payment as failed. Other event types get 200 with `"ignored": true` and have no effect.

**Checks, in this order.** The header must have exactly this form, the signature must match (compared in constant time), and `t` may differ from the server's clock by at most `PAYMENT_WEBHOOK_TOLERANCE_SEC` in either direction. The default is 300 seconds, and 1 to 3600 is allowed. Only then is the event read or stored. Because `t` is signed, an old request can't be given a new time.

| Status | Code | When |
| --- | --- | --- |
| 400 | `INVALID_WEBHOOK_PAYLOAD`, `PAYMENT_AMOUNT_MISMATCH`, `PAYMENT_CURRENCY_MISMATCH` | The signed event is incomplete or doesn't match the payment |
| 401 | `INVALID_WEBHOOK_SIGNATURE` | The header is missing or malformed, has no timestamp, or the signature doesn't match |
| 401 | `WEBHOOK_TIMESTAMP_OUT_OF_TOLERANCE` | The signature is right, but the timestamp is too old or too far in the future |
| 404 | `PAYMENT_NOT_FOUND` | No payment belongs to the event |
| 409 | `REQUEST_IN_PROGRESS` | The same event is being processed right now. Send it again later |
| 409 | `IDEMPOTENCY_KEY_MISMATCH` | The event ID was already used with different content |
| 503 | `WEBHOOK_SECRET_NOT_CONFIGURED` | `PAYMENT_WEBHOOK_SECRET` is empty |

**Replays and concurrency.** Every event ID is stored per provider. A repeated event gets the first answer with `"replayed": true`, provided its own timestamp is still fresh, so a retry has to be signed again. The payment and order change together in one transaction with both rows locked. If it fails, nothing is kept and the provider can send the event again.

**Limitations.**

- `POST /api/payments/webhooks/:provider` is the older path. It also takes `X-Signature`, but without that header it still accepts the mock gateway's `X-Mock-Signature` or `X-Webhook-Signature`, which sign only the body and have no timestamp.
- Only the simulated `mock_gateway` exists, and it is refused in production. A real provider's adapter has to check that provider's own signature and timestamp in `verifyAndParseWebhook`.

## POST /api/eval/actors

Gives an automated evaluator ready-made accounts around a place. It is off by default.

| Variable | Default | Meaning |
| --- | --- | --- |
| `EVAL_MODE_ENABLED` | `false` | Only exactly `true` turns it on |
| `EVAL_SECRET` | *(empty)* | Optional, at least 32 characters. Only for getting the evaluation admin |

The brief's evaluator sends no extra header, so none is needed: while the mode is on, **anyone who can reach the server can get these test accounts**. To limit what that allows:

- The server refuses to start with the mode on if `NODE_ENV=production`, or if a secret is set but too short.
- The admin is only created and returned if the request has the right `X-Eval-Secret` header. A wrong one gets 401.
- The endpoint only touches its own accounts, and counts towards the request limit.

Turn the mode off as soon as the evaluation is over. While the mode is off, the endpoint answers 404 `ROUTE_NOT_FOUND`, like a path that doesn't exist. Restaurants need MongoDB for their menus.

```bash
curl -X POST http://localhost:5000/api/eval/actors \
  -H "X-Eval-Secret: $EVAL_SECRET" -H "Content-Type: application/json" \
  -d '{"riders": 3, "restaurants": 2, "customers": 5, "near": {"lat": 26.7606, "lng": 83.3732}, "rider_capacity": 2}'
```

| Field | Values |
| --- | --- |
| `riders`, `customers` | 0 to 200 |
| `restaurants` | 0 to 50 |
| `near.lat`, `near.lng` | The centre: latitude -85 to 85, longitude -180 to 180 |
| `rider_capacity` | How many deliveries each rider can have at once, 1 to 50. Default 1 |

Everything except `rider_capacity` is required. Unknown fields are ignored.

```json
{
  "status": "ok",
  "riders": [{ "id": "b2...", "token": "...", "capacity": 2 }],
  "restaurants": [{ "id": "c4...", "token": "..." }],
  "customers": [{ "id": "d6...", "token": "..." }],
  "data": {
    "admin": { "id": "a1...", "name": "Evaluation Admin", "role": "ADMIN", "token": "...", "tokenExpiresIn": 900, "refreshToken": "..." },
    "riders": [
      {
        "id": "b2...", "userId": "b3...", "name": "Evaluation Rider 1", "role": "RIDER", "token": "...", "tokenExpiresIn": 900, "refreshToken": "...",
        "isVerified": true, "availability": "AVAILABLE", "capacity": 2, "location": { "lat": 26.7562, "lng": 83.3777 }
      }
    ],
    "restaurants": [
      {
        "id": "c4...", "ownerId": "c5...", "name": "Evaluation Kitchen 1", "role": "RESTAURANT_OWNER", "token": "...", "tokenExpiresIn": 900, "refreshToken": "...",
        "isOpen": true, "location": { "lat": 26.7586, "lng": 83.3753 },
        "menu": [{ "id": "66f0...", "name": "Paneer Tikka", "pricePaise": 24900 }]
      }
    ],
    "customers": [
      {
        "id": "d6...", "name": "Evaluation Customer 1", "role": "CUSTOMER", "token": "...", "tokenExpiresIn": 900, "refreshToken": "...",
        "deliveryAddressId": "d7...", "location": { "lat": 26.7511, "lng": 83.3829 }
      }
    ]
  }
}
```

The lists are shortened here. `admin` is only there with the secret. Without it, leave out the header in the example. `id` is the one the other endpoints take: the rider ID for `/api/riders/:id/...`, the restaurant ID, or the user ID. `token` is a normal access token for `Authorization: Bearer`.

- Restaurants are approved, open and have three dishes. They are at most 500 m from the centre, riders 1 km and customers 2 km.
- Riders are verified, available and online at `location`, their starting position. Being online lasts `RIDER_LOCATION_TTL_SEC` (60 seconds). After that a rider needs a position update from `POST /api/riders/:id/location`, or another call to this endpoint.
- Customers have a saved address, `deliveryAddressId`, for placing orders. They can save more with [POST /api/addresses](addresses-api.md).

**Repeated and simultaneous requests** return the same actors with new sessions. A larger count adds actors and a smaller one returns fewer; nothing is deleted. Each call makes riders available again with the requested capacity.

**Riders with an unfinished delivery are not returned again.** The endpoint can't tell a delivery that an earlier run abandoned from one that is still going on, so it changes neither the delivery nor its rider, and returns another rider with all capacity free instead. The earlier tokens keep working, so a delivery can be finished with them. When it is finished or cancelled, its rider is used again. To keep riders online during a run, send positions to `POST /api/riders/:id/location` rather than calling this endpoint again. A different centre has its own riders, restaurants and customers, so existing ones never move. There is one admin for all of them. If MySQL is reset but MongoDB is not, new restaurants replace the old catalog entries. Actors an admin has suspended, unverified or disabled stay that way.

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | A field is missing or out of range |
| 401 | `INVALID_EVAL_SECRET` | An `X-Eval-Secret` was sent and is wrong |
| 409 | `EVAL_ACTOR_DISABLED` | One of the requested accounts was disabled |
| 503 | `MONGODB_UNAVAILABLE` | Restaurants were requested without MongoDB. Nothing is created |

**Security.** The endpoint only ever touches its own accounts. Their email addresses and phone numbers are ones that registration refuses, so they can't collide with a real user or be registered by someone else first. Their passwords are random and unknown, so there is no password login. The secret gives access to an admin and the restaurants appear in public listings, so use a separate database for evaluation and never point production at it.

**Not in the brief:** the request fields for creating an order and for a rider's position, the type of `total`, the unit of `amount` and the 300 second tolerance are this project's own choices.

## Tests

`npm run test:api-contracts` needs its own empty, migrated MySQL database and an empty Redis database, and a MongoDB server on which it creates and drops its own database. It refuses to run against the configured ones. See `scripts/lib/isolatedStores.js`. The README has the setup commands for Bash and PowerShell.

`npm run test:order-journey` needs the same stores. It starts the real server and follows one order from these actors to the delivery.
