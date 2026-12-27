# Tomato Live Architecture

Tomato Live is one Node.js 22 / Express 5 backend with clear modules. The HTTP API, live tracking and three background workers run in one process. The React frontend is only a starter page.

```mermaid
flowchart LR
  Clients[Customers, restaurants, riders, admins] -->|REST, SSE| API
  Provider[Payment provider, simulated] -->|signed webhook| API
  subgraph Backend[Backend process]
    API[API and tracking streams]
    Dispatch[Dispatch worker]
    Routing[Routing worker]
    Refund[Refund worker]
  end
  API --> MySQL[(MySQL)]
  API --> Redis[(Redis)]
  API --> MongoDB[(MongoDB)]
  Dispatch --> MySQL
  Dispatch --> Redis
  Routing --> MySQL
  Routing --> Redis
  Refund --> MySQL
```

## Modules

Everything is in `backend/src/`.

| Folder | Role |
| --- | --- |
| `routes/`, `validators/`, `controllers/` | Paths, input checks with Zod, HTTP answers |
| `middleware/` | Sign-in, roles, rate limits, one error format |
| `services/` | Business rules, transactions and workers |
| `gateways/`, `routing/`, `ai/` | Replaceable adapters for payments, routes and the optional AI provider |
| `models/`, `../prisma/` | MongoDB models, MySQL schema and migrations |
| `docs/` | The OpenAPI document and the page at `/docs` |

## Data stores

| Store | Holds | If it is down |
| --- | --- | --- |
| MySQL | Accounts, addresses, orders, payments, refunds, riders, offers, assignments, routing jobs, idempotency records. It decides the state of every order | The server doesn't start |
| Redis | Sessions, latest rider positions, live ETA, route cache, rate limits, tracking signals | Sign-in answers 503 and no new offers are made |
| MongoDB | Restaurant catalogue, menus, sampled rider position history | Menus and checkout answer 503 |

## Order lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant, after payment
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED
  ACCEPTED --> CANCELLED
  READY --> CANCELLED
```

- Inside, the states are finer. `PLACED` is `PENDING_PAYMENT` or `CONFIRMED`, and `READY` is `READY_FOR_PICKUP`, `SEARCHING_RIDER` or `RIDER_ASSIGNED`. There is also a final `FAILED` state.
- One transition table in `utils/orderStateMachine.js` decides what is legal. Anything else answers 409.
- A change locks the order row, checks its version and writes the status history in the same transaction.
- `POST /api/orders` needs an `Idempotency-Key`. The key, a hash of the body and the answer are stored in MySQL, so a retry gets the same order and a different body gets 409.
- Customers can cancel until a rider is assigned, and restaurants until the rider search starts. A paid order that is cancelled gets a refund request, less any cancellation fee.

## Payment webhook

1. Check the HMAC-SHA256 signature over the timestamp and the raw body, in constant time.
2. Refuse a timestamp more than 300 seconds away from the server's clock.
3. Store the event ID, so a repeated event is applied only once.
4. Lock the order and the payment, and confirm both in one transaction.

A restaurant can accept an online order only after this. Cash on delivery orders are confirmed at once.

## Dispatch

`READY` orders in MySQL are the queue. A request only wakes the worker. The worker also polls every 2 seconds, so a restart loses nothing.

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant M as MySQL
  participant W as Dispatch worker
  participant X as Redis
  participant D as Rider
  R->>M: READY
  W->>M: Find ready orders
  W->>X: Nearest online riders
  W->>M: Lock order and rider, create offer (30 s)
  D->>M: Accept: lock order, rider, offer
  M-->>D: Assigned, or 409 if too late
```

- Redis suggests riders, nearest first, within 3 km and then in steps up to 10 km. MySQL decides whether each one is verified, available and has room.
- **No double assignment:** all work locks the order, then the rider, then the offer. `activeOrderKey` is unique on offers and on assignments, so MySQL itself refuses a second active one.
- **Capacity:** open offers count towards it, and accepting raises the rider's count only while it is below the maximum.
- **Late answers:** after 30 seconds an accept gets 409 `OFFER_EXPIRED`. The order goes to the next rider and is not offered to the same one again.
- Workers skip orders that are locked, so several can run side by side.

## Rider positions

One Redis script stores the position in a `GEO` index, keeps the latest details and renews a 60-second heartbeat. It ignores a position older than the stored one. A rider without a heartbeat is offline and gets no offers.

Positions are never written to MySQL. MongoDB gets at most one per rider every 30 seconds, without delaying the request, and keeps it for 7 days.

## Live tracking and ETA

`GET /api/orders/:id/track` answers with server-sent events, or with JSON for ordinary requests. Redis Pub/Sub carries the changes. Since it can lose messages, each stream also reads its order again every 30 seconds.

- **Before a rider is assigned**, the ETA is the remaining preparation time, an allowance for dispatch and pickup, and the route to the customer. The first estimate is kept for comparison.
- **After that**, it is worked out from the rider's position and kept in Redis. It is refreshed while someone is tracking, when the rider has moved about 100 metres or after 2 minutes.

## Customer support

`POST /api/support/ask` looks facts up with read-only tools, such as `get_order_status` and `get_delay_reason`, and only for the customer's own orders. The backend writes every sentence that states a fact.

Without an AI provider, keywords choose the tools. With one, the model chooses them, and a reply that breaks the rules is replaced by the version without AI.

The delay reason is the step that ran over its plan most: acceptance, preparation, rider search, pickup or travel. Admins get the same reasons for all late orders from `GET /api/admin/delays`.

## Background workers

| Worker | Work | If it fails |
| --- | --- | --- |
| Dispatch | Offers ready orders and closes expired offers | The next pass tries again |
| Routing | Gets the route for an order's ETA, outside any transaction | Retries with growing waits. The estimate from the straight-line distance stays |
| Refund | Sends refunds and checks unclear results with the provider | Retries, and never sends a second refund while the first is unclear |

## Security

- Short-lived JWT access tokens, with refresh tokens that change on every use. Sessions are in Redis and can be revoked.
- Passwords are hashed with Argon2id. Every signed-in request checks the account and its role in MySQL.
- Limits are counted per IP address in Redis: one for the whole API, and a stricter one for sign-in.
- `POST /api/eval/actors` exists only while `EVAL_MODE_ENABLED=true`. Then anyone who can reach the server can get test accounts.

## Known limits

- Payments are simulated and kept in one process's memory, so the backend must run as a single process for now. A restart loses the provider's side of open payments.
- Routes are simulated by default, and those ETAs are marked as approximate.
- `NODE_ENV=production` is refused until a real payment provider exists.
- The load of 300 orders in 2 minutes with 100 riders passed on one development machine. A hosted server has not been load-tested.
- Batching two orders on one route and surge-aware assignment are not built.

More detail: [API contracts](backend/docs/api-contracts.md), [support](backend/docs/support-api.md), [addresses](backend/docs/addresses-api.md), [deployment](backend/docs/deployment.md) and the [README](README.md).
