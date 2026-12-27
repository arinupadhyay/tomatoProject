# Tomato — Customer Application

**Tomato Live** is the backend of a food delivery platform: orders, payments, dispatch to riders, live tracking and customer support. The frontend is only a starter page.

## Architecture

This repository contains two separate applications:

- **`frontend/`** — React + Vite customer application (JavaScript, React Router, Axios)
- **`backend/`** — Express.js API using ES Modules with MySQL, MongoDB and Redis, and three background workers (refunds, routing, dispatch)

### Database Responsibilities

Each database owns a distinct set of responsibilities to avoid unnecessary duplication:

| Store | Library | Responsibilities | If it is down |
| --- | --- | --- | --- |
| **MySQL** | Prisma ORM | Accounts, addresses, restaurants, orders, payments, refunds, riders, offers, assignments, routing jobs | The server doesn't start |
| **MongoDB** | Mongoose | Restaurant catalogue, menus, rider location history | Menus and checkout answer 503 |
| **Redis** | ioredis | Sessions, latest rider positions, rate limits, live tracking | Sign-in answers 503 and no new offers are made |

## Project Structure

```text
tomatoProject/
├── .gitignore
├── package.json
├── README.md
├── backend/
│   ├── .env.example
│   ├── .gitignore
│   ├── package.json
│   ├── docs/               # API contracts, address and support APIs, deployment
│   ├── prisma/             # MySQL schema and migrations
│   ├── scripts/            # test suites, simulate, admin:create
│   └── src/
│       ├── app.js
│       ├── server.js       # startup, workers, shutdown
│       ├── ai/             # optional AI provider for support
│       ├── config/
│       ├── controllers/
│       ├── docs/           # OpenAPI document and page for /docs
│       ├── gateways/       # payment providers (only a simulated one)
│       ├── middleware/
│       ├── models/         # MongoDB
│       ├── routes/
│       ├── routing/        # route providers (simulated, Google)
│       ├── services/
│       ├── utils/
│       └── validators/
└── frontend/
    ├── .env.example
    ├── .gitignore
    ├── index.html
    ├── package.json
    ├── vite.config.js
    └── src/
        ├── App.jsx
        ├── index.css
        ├── main.jsx
        ├── components/
        │   ├── Footer.jsx
        │   └── Header.jsx
        ├── context/
        ├── hooks/
        ├── layouts/
        │   └── MainLayout.jsx
        ├── pages/
        │   ├── HomePage.jsx
        │   └── NotFoundPage.jsx
        ├── services/
        │   ├── api.js
        │   └── healthService.js
        └── utils/
```

## Prerequisites

- **Node.js** 22 or newer (tested with Node.js 22). `helmet` 9 in the backend requires it
- **npm** 9+
- **MySQL** 8 (tested with 8.0). The server doesn't start without it
- **MongoDB** (required for menus and ordering)
- **Redis** (required for sign-in, rider locations and dispatch)

## Setup Instructions

### 1. Install Dependencies

```bash
npm --prefix backend install
npm --prefix frontend install
```

The commands in this README work in Bash and PowerShell. Where they differ, both versions are shown.

### 2. Configure Environment Variables

Copy each `.env.example` file to `.env` and fill in your local values. Never commit real `.env` files.

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

#### Backend (`backend/.env`)

| Variable | Description | Default |
| --- | --- | --- |
| `NODE_ENV` | Runtime environment (`development`, `test`, `staging`, `production`) | `development` |
| `PORT` | Port the Express server listens on | `5000` |
| `CLIENT_URL` | Allowed frontend origin for CORS | `http://localhost:5173` |
| `MONGODB_URI` | MongoDB connection string for Mongoose | *(empty — skipped if unset)* |
| `DATABASE_URL` | MySQL connection string for Prisma ORM | *(empty — the server doesn't start)* |
| `SHADOW_DATABASE_URL` | Second, empty MySQL database, only for creating new migrations with `prisma migrate dev` | *(empty)* |
| `REDIS_URL` | Redis connection string | *(empty — sign-in and dispatch off)* |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Two different random secrets for session tokens. At least 32 characters in staging and production | *(empty — the server doesn't start)* |
| `JWT_ACCESS_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN` | Token lifetimes | `15m`, `7d` |
| `TRUST_PROXY` | Number of reverse proxies in front of the server | `0` |
| `ROUTING_PROVIDER` | `mock_routing` (simulated, refused in production) or `google_routes` | `mock_routing` |
| `GOOGLE_MAPS_API_KEY` | Required for `google_routes` | *(empty)* |
| `REFUND_WORKER_ENABLED`, `ROUTING_WORKER_ENABLED`, `DISPATCH_WORKER_ENABLED` | Turn a background worker off with `false`. All three are off when `NODE_ENV=test` | `true` |
| `DISPATCH_INITIAL_RADIUS_M`, `DISPATCH_RADIUS_STEP_M`, `DISPATCH_MAX_RADIUS_M` | How far from the restaurant riders are looked for, in metres | `3000`, `2000`, `10000` |
| `DISPATCH_OFFER_TIMEOUT_SEC` | How long a rider has to answer an offer | `30` |
| `RIDER_LOCATION_TTL_SEC` | How long a rider counts as online after a position update | `60` |
| `PAYMENT_PROVIDER` | Payment provider (only the simulated `mock_gateway` exists) | `mock_gateway` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC key for payment webhooks and payment verification | *(empty — the server doesn't start)* |
| `PAYMENT_WEBHOOK_TOLERANCE_SEC` | Largest allowed age, or lead, of a webhook's signed timestamp (1 to 3600) | `300` |
| `EVAL_MODE_ENABLED` | Turns on `POST /api/eval/actors`. Refused in production | `false` |
| `EVAL_SECRET` | Optional, at least 32 characters. Sent as `X-Eval-Secret`, it adds an admin to that endpoint's answer | *(empty)* |
| `API_RATE_LIMIT_PER_MIN` | Requests per minute from one IP address, all endpoints together (10 to 100000) | `6000` |
| `SUPPORT_RATE_LIMIT_PER_MIN` | Support questions per customer per minute | `10` |
| `AI_SUPPORT_PROVIDER` | AI wording for support answers (`none`, `anthropic`) | `none` |
| `AI_SUPPORT_MODEL` | Model ID of the AI provider, required to use AI | *(empty — AI off)* |
| `ANTHROPIC_API_KEY` | Anthropic API key, required to use AI | *(empty — AI off)* |
| `AI_SUPPORT_TIMEOUT_MS` | Longest wait for the AI provider | `10000` |

The remaining worker, ETA and tracking settings are explained in [backend/.env.example](backend/.env.example).

#### Frontend (`frontend/.env`)

| Variable | Description | Default |
| --- | --- | --- |
| `VITE_API_BASE_URL` | Base URL for backend API requests via Axios | `http://localhost:5000/api` |

### 3. Set Up the Databases

Create an empty MySQL database named as in `DATABASE_URL`, then apply the migrations from `backend/`:

```bash
cd backend
npx prisma generate
npx prisma migrate deploy
```

`migrate deploy` only applies migrations that are missing, so it is also the command for deployments. Never use `prisma migrate reset` or `prisma db push` on a database whose data matters. MongoDB and Redis need no setup beyond a running server.

### 4. Run the Applications

Open two terminals (one for each app):

**Backend (development with auto-reload):**
```bash
npm --prefix backend run dev
```
Or from the root directory:
```bash
npm run dev:backend
```

**Frontend (Vite dev server):**
```bash
npm --prefix frontend run dev
```
Or from the root directory:
```bash
npm run dev:frontend
```

### 5. Check That It Runs

With the backend running, visit or curl:

```bash
curl http://localhost:5000/api/health
```

The endpoint reports server status and the current state of the MySQL, MongoDB and Redis connections without exposing credentials or connection strings.

## Order, Rider, Payment and Evaluation APIs

| Endpoint | Who | What it does |
| --- | --- | --- |
| `GET /docs`, `/docs/openapi.json` | Anyone | The API reference as a page, and as an OpenAPI 3.1 document |
| `POST /api/auth/register`, `/login`, `/refresh` | Anyone | Accounts and sessions. Customers and riders can register |
| `GET /api/discover/restaurants`, `/:id/menu` | Anyone | Restaurants and menus |
| `GET /api/addresses`, `POST /api/addresses` | Customer | Lists and saves their own delivery addresses. An order needs one |
| `POST /api/orders` with an `Idempotency-Key` header | Customer | Places an order once per key |
| `POST /api/orders/:id/cancel` | Customer, restaurant, admin | Cancels, with a refund if one is due |
| `POST /api/payments/initiate` | Customer | Starts an online payment |
| `POST /api/orders/:id/status` | Restaurant, assigned rider, admin | Moves an order to its next status |
| `GET /api/riders/:id/offers` | The rider themselves | Lists open or past delivery offers |
| `POST /api/riders/:id/offers/:offerId/accept`, `/reject` | The rider themselves | Answers an offer |
| `POST /api/riders/:id/location` | The rider themselves | Sends a GPS position |
| `GET /api/orders/:id/track` | Customer, restaurant, assigned rider, admin | Position, status and ETA: once as JSON, or live as server-sent events with `Accept: text/event-stream` or at `/track/stream` |
| `GET /api/orders/:id` | Customer, restaurant, assigned rider, admin | Reads an order |
| `GET /api/admin/delays` | Admin | Late orders, classified by the step that held them up |
| `POST /api/payments/webhook` | Payment provider, signed and timestamped with `X-Signature` | Applies a payment event exactly once |
| `POST /api/eval/actors` | Anyone while `EVAL_MODE_ENABLED=true`, off by default | Returns ready-made riders, restaurants and customers near a place |

```bash
curl -X POST http://localhost:5000/api/orders/$ORDER_ID/status \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status": "PREPARING"}'
```

```powershell
Invoke-RestMethod -Method Post "http://localhost:5000/api/orders/$OrderId/status" `
  -Headers @{ Authorization = "Bearer $AccessToken" } `
  -ContentType 'application/json' `
  -Body '{"status": "PREPARING"}'
```

See [backend/docs/api-contracts.md](backend/docs/api-contracts.md) for roles, request and response examples, errors, retry behaviour, evaluation mode and known limitations, and [backend/docs/addresses-api.md](backend/docs/addresses-api.md) for the address fields.

## Customer Support

`POST /api/support/ask` answers a signed-in customer's question about their orders, using only data the backend holds.

```bash
curl -X POST http://localhost:5000/api/support/ask \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message": "When will my order arrive?", "orderId": "<order UUID>"}'
```

```powershell
Invoke-RestMethod -Method Post http://localhost:5000/api/support/ask `
  -Headers @{ Authorization = "Bearer $AccessToken" } `
  -ContentType 'application/json' `
  -Body '{"message": "When will my order arrive?", "orderId": "<order UUID>"}'
```

```json
{
  "status": "ok",
  "data": {
    "support": {
      "intent": "ETA",
      "answer": "A reliable arrival time is currently unavailable because the rider's last position is too old. Order TM-MJN2K1-A1B2C3 has a rider assigned. Your rider, Asha, has not picked it up yet.",
      "source": "DETERMINISTIC",
      "toolCalls": ["get_order_status", "get_eta"],
      "needsClarification": false
    }
  }
}
```

The response is shortened here. Intents are `ORDER_STATUS`, `RIDER_LOCATION`, `DELIVERY_DELAY`, `ETA`, `PAYMENT`, `CANCELLATION`, `RESTAURANT_STATUS`, `GENERAL_SUPPORT` and `UNKNOWN`.

Every fact is looked up by a read-only tool, such as `get_order_status` or `get_delay_reason`, and `toolCalls` names the ones used. It works without an AI provider: keywords choose the intent and with it the tools. With `AI_SUPPORT_PROVIDER=anthropic`, a model and a key, the model calls the tools and chooses the intent and the connecting words, but every fact is still a sentence written by the backend. If the AI fails, the answer falls back to the version without AI.

See [backend/docs/support-api.md](backend/docs/support-api.md) for all fields, errors, privacy notes and limitations.

## Demonstrating the Order Journey

One command runs the whole journey against the real server process, with its workers: evaluation actors, order, signed payment webhook, preparation, offers with a rejection and an expiry, simultaneous acceptance, rider capacity, GPS, tracking, live events, ETA, delivery and support answers.

Like every test suite, it needs its own stores, separate from the ones in `backend/.env`: a new MySQL database, an empty Redis database and a MongoDB server. Name them only in the `TEST_...` variables below, **never in `backend/.env`**. The test refuses to run if a `TEST_...` store is also the configured one.

`migrate deploy` reads only `DATABASE_URL`, so these commands set it to the test database for that one step. A variable set in the terminal wins over `backend/.env`. The step creates the MySQL database if it doesn't exist and the user is allowed to.

**Bash:**

```bash
cd backend
export ISOLATED_TEST_STORES=yes
export TEST_DATABASE_URL=mysql://USER:PASSWORD@127.0.0.1:3306/tomato_test
export TEST_REDIS_URL=redis://127.0.0.1:6379/15
export TEST_MONGODB_URI=mongodb://127.0.0.1:27017
DATABASE_URL="$TEST_DATABASE_URL" npx prisma migrate deploy
npm run test:order-journey
```

**PowerShell:**

```powershell
cd backend
$env:ISOLATED_TEST_STORES = 'yes'
$env:TEST_DATABASE_URL = 'mysql://USER:PASSWORD@127.0.0.1:3306/tomato_test'
$env:TEST_REDIS_URL = 'redis://127.0.0.1:6379/15'
$env:TEST_MONGODB_URI = 'mongodb://127.0.0.1:27017'
$env:DATABASE_URL = $env:TEST_DATABASE_URL
npx prisma migrate deploy
Remove-Item Env:DATABASE_URL   # otherwise the test refuses to run
npm run test:order-journey
```

It takes about 20 seconds, prints one line per step and removes what it created. It refuses to run on stores that contain data or that the app is configured to use.

To walk through it by hand, start the server with `EVAL_MODE_ENABLED=true`. Then follow these steps, with the tokens and IDs of the first one:

1. `POST /api/eval/actors` returns riders, restaurants and customers, each with a `token`. Menus and address IDs are in `data`.
2. The customer places the order with `POST /api/orders`, an `Idempotency-Key` header and this body: `{"restaurantId": "...", "deliveryAddressId": "...", "items": [{"menuItemId": "...", "quantity": 1}], "paymentMethod": "UPI"}`.
3. Send a signed `{"id": "evt_1", "type": "payment.succeeded", "data": {"order_id": "...", "amount": 291.45}}` with the order's `id` and `total` to `POST /api/payments/webhook`. Only now can the order be accepted.
4. The restaurant sends `ACCEPTED`, then `READY`, to `POST /api/orders/:id/status`.
5. The nearest rider sees the offer in `GET /api/riders/:id/offers` and accepts it within 30 seconds. Riders who sent no position for 60 seconds get no offers: call the first endpoint again before anyone has accepted, or `POST /api/riders/:id/location`.
6. The customer opens `GET /api/orders/:id/track/stream` while the rider sends positions.
7. The rider sends `PICKED_UP`, then `DELIVERED`, to `POST /api/orders/:id/status`.
8. The customer reads `GET /api/orders/:id` and asks `POST /api/support/ask`.

[backend/docs/api-contracts.md](backend/docs/api-contracts.md) has the exact requests, including how to sign the webhook with `openssl`.

## Simulating Dispatch Under Load

`npm run simulate` creates 200 orders and 100 moving riders over HTTP. Every order is paid by a signed webhook, prepared, offered, accepted and delivered. Riders send a position every 5 seconds. Each accept is sent twice at once, and also by a rider who was not offered the order. The command fails if an order gets two riders, a rider has more orders than their capacity, or an order isn't delivered.

It needs a running server with `EVAL_MODE_ENABLED=true` and the same `PAYMENT_WEBHOOK_SECRET`. **It creates real rows there**, so only use a server with throwaway data.

```bash
npm --prefix backend run simulate -- --url http://localhost:5000
npm --prefix backend run simulate -- --orders 300 --riders 100 --seconds 120   # the brief's load
```

The other options are at the top of [backend/scripts/simulate.js](backend/scripts/simulate.js).

## How Dispatch Stays Correct

- **Work comes from a durable queue, not from the request.** A `READY` order is a row in MySQL. The dispatch worker finds it, and a request only wakes the worker. A restart loses nothing.
- **One order never gets two riders.** Offering and accepting lock the order row, then the rider row, always in that order. `activeOrderKey` is unique on offers and on assignments, so MySQL refuses a second open one even if the code were wrong.
- **A rider never exceeds their capacity.** Under the rider lock, open offers count towards the capacity before a new offer is made. Accepting raises the count only while it is below `maxCapacity`.
- **Accepting too late:** the time limit is checked under the same locks. After 30 seconds the answer is 409 `OFFER_EXPIRED`, whether or not the worker has closed the offer yet. The order then goes to the next nearest rider and is not offered to the same one again.
- **Location writes scale** because a ping writes nothing to MySQL. It only reads the account and the rider there, by key, to check access. One Redis script updates the rider's `GEO` entry, last position and a 60-second heartbeat. It ignores a position older than the stored one. MongoDB keeps one position per rider every 30 seconds, without delaying the request. A rider without a heartbeat is left out of the search.

## Tests

Each suite is `npm --prefix backend run test:<name>`; [backend/package.json](backend/package.json) lists them all.

**Every suite only uses the `TEST_...` stores shown above, never `DATABASE_URL`, `REDIS_URL` or `MONGODB_URI`.** It refuses to run, before it changes anything, if

- `ISOLATED_TEST_STORES=yes`, `TEST_DATABASE_URL` or `TEST_REDIS_URL` is missing,
- a test store is also the one the app is configured to use, or `NODE_ENV` is `production`, or
- the MySQL or Redis database it is about to change already contains data.

`order-journey`, `evaluator-contract`, `api-contracts`, `addresses` and `mongodb` also need `TEST_MONGODB_URI`, and use a new, randomly named database there. `isolation-guard` starts all other suites with unsafe settings and checks that each one refuses.

Use a new MySQL database and an empty Redis database for each suite. To check the stores in `backend/.env` instead, start the server and open `/api/health`.

Suites for sign-in, orders and payments also need `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` and `PAYMENT_WEBHOOK_SECRET`, in the terminal or in `backend/.env`. Any random values will do.

## Assumptions

The evaluation endpoint, offers, order fields, webhook body and webhook signature follow the internship brief. It leaves these details open, so they are this project's own choices:

- **Order total:** `total` is a number in rupees.
- **Webhook amount:** `data.amount` may be the order's total in rupees or in paise. Anything else is refused.
- **Webhook age:** a signed timestamp may be 300 seconds old at most (`PAYMENT_WEBHOOK_TOLERANCE_SEC`).
- **Requests the brief doesn't show:** the fields for creating an order and for a rider's position.

## Known Limitations

- **Payments are simulated.** `mock_gateway` is the only payment provider. No money moves. It keeps its orders, payments and refunds in the memory of one server process, so they are lost on a restart and not shared between processes. Orders and payments in MySQL are not affected.
- **The backend can't run with `NODE_ENV=production` yet**, because the simulated gateway is refused there and no real one exists. Use `staging` for the evaluation.
- **Routes are simulated by default.** `mock_routing` estimates from the straight-line distance, and such ETAs are marked `isApproximate`. The `google_routes` adapter has only been tested with simulated Google responses.
- **Load:** `npm run simulate` has only been run on one development machine, with the databases on it too. 300 orders in 2 minutes with 100 riders were all delivered, without a double assignment. There is no benchmark of a hosted server or for 50,000 orders per day.
- **Orders placed before the migration `widen_order_address_snapshot`** keep their stored address. If it was longer than 500 characters, its end was cut off and is not restored.
- **Saved addresses can't be edited or deleted** through the API yet, only listed and added.
- **Rate limits:** an evaluator sending everything from one IP address can reach them and gets 429 `RATE_LIMITED`.
  - All endpoints together: `API_RATE_LIMIT_PER_MIN` requests per minute per IP address, 6,000 by default. [deployment.md](backend/docs/deployment.md#rate-limits) explains the value and has a live demonstration.
  - `POST /api/auth/register`, `/login` and `/refresh` together: 20 requests per 15 minutes per IP address, not a setting. Tokens from `POST /api/eval/actors` don't count towards this.
  - The counts are kept in Redis and shared by all backend processes that use it. Without Redis each process counts for itself, so the total allowed grows with the number of processes.
  - Behind a reverse proxy, `TRUST_PROXY` must be set, or all clients share one limit.
- **Cash on delivery** payments stay `PENDING` after the delivery.
- **Refunds:** a refund the provider never settles stays in progress, without an alert.
- **Frontend:** only a starter page. The order journey is available through the API.

## Deployment

[backend/docs/deployment.md](backend/docs/deployment.md) lists what the host needs, all settings for the evaluation server, and the commands for a backup, the migrations and the first admin (`npm run admin:create`).

## Production Scripts

```bash
npm run build:frontend   # Builds frontend static assets into frontend/dist
npm run start:backend    # Starts backend without watch mode
```
