# Tomato — Customer Application

Initial monorepo setup for **Tomato**, a production-oriented food delivery platform.

## Architecture

This repository contains two separate applications:

- **`frontend/`** — React + Vite customer application (JavaScript, React Router, Axios)
- **`backend/`** — Express.js API using ES Modules with independent MongoDB and MySQL connections

### Database Responsibilities

Each database owns a distinct set of responsibilities to avoid unnecessary duplication:

| Database | ORM / ODM | Responsibilities |
| --- | --- | --- |
| **MongoDB** | Mongoose | Restaurant information, menus and dishes, dish customisations, restaurant reviews, recommendation-related catalogue data |
| **MySQL** | Prisma ORM | Customer accounts, saved addresses, orders, payments, wallets and wallet transactions |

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
│   ├── prisma/
│   │   └── schema.prisma
│   └── src/
│       ├── app.js
│       ├── server.js
│       ├── config/
│       │   ├── env.js
│       │   ├── mongodb.js
│       │   └── mysql.js
│       ├── controllers/
│       │   └── health.controller.js
│       ├── middleware/
│       │   └── errorHandler.js
│       ├── models/
│       ├── routes/
│       │   ├── health.routes.js
│       │   └── index.js
│       ├── services/
│       ├── utils/
│       │   └── AppError.js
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

- **Node.js** 18+ (tested with Node.js 22)
- **npm** 9+
- **MongoDB** instance (optional for initial boot; required for MongoDB features)
- **MySQL** instance (optional for initial boot; required for MySQL/Prisma features)

## Setup Instructions

### 1. Install Dependencies

```bash
npm --prefix backend install
npm --prefix frontend install
```

### 2. Configure Environment Variables

Copy each `.env.example` file to `.env` and fill in your local values. Never commit real `.env` files.

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

#### Backend (`backend/.env`)

| Variable | Description | Default |
| --- | --- | --- |
| `NODE_ENV` | Runtime environment (`development`, `production`, `test`) | `development` |
| `PORT` | Port the Express server listens on | `5000` |
| `CLIENT_URL` | Allowed frontend origin for CORS | `http://localhost:5173` |
| `MONGODB_URI` | MongoDB connection string for Mongoose | *(empty — skipped if unset)* |
| `DATABASE_URL` | MySQL connection string for Prisma ORM | *(empty — skipped if unset)* |
| `PAYMENT_PROVIDER` | Payment provider (only the simulated `mock_gateway` exists) | `mock_gateway` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC key for payment webhooks and payment verification | *(empty — both refused)* |
| `PAYMENT_WEBHOOK_TOLERANCE_SEC` | Largest allowed age, or lead, of a webhook's signed timestamp (1 to 3600) | `300` |
| `EVAL_MODE_ENABLED` | Turns on `POST /api/eval/actors`. Refused in production | `false` |
| `EVAL_SECRET` | Secret for that endpoint, at least 32 characters | *(empty)* |
| `SUPPORT_RATE_LIMIT_PER_MIN` | Support questions per customer per minute | `10` |
| `AI_SUPPORT_PROVIDER` | AI wording for support answers (`none`, `anthropic`) | `none` |
| `AI_SUPPORT_MODEL` | Claude model ID, required to use AI | *(empty — AI off)* |
| `ANTHROPIC_API_KEY` | Anthropic API key, required to use AI | *(empty — AI off)* |
| `AI_SUPPORT_TIMEOUT_MS` | Longest wait for the AI provider | `5000` |

#### Frontend (`frontend/.env`)

| Variable | Description | Default |
| --- | --- | --- |
| `VITE_API_BASE_URL` | Base URL for backend API requests via Axios | `http://localhost:5000/api` |

### 3. Prisma Setup (MySQL)

Validate the Prisma schema and generate the Prisma client from `backend/`:

```bash
npm --prefix backend run prisma:validate
npm --prefix backend run prisma:generate
```

No business tables are defined yet. Once models are added to `backend/prisma/schema.prisma`, run migrations against a live MySQL database.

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

### 5. Verify Health Check!!!!!!!

With the backend running, visit or curl:::

```bash
curl http://localhost:5000/api/health
```

The endpoint reports server status and the current state of both database connections without exposing credentials or connection strings.

## Order, Rider, Payment and Evaluation APIs

| Endpoint | Who | What it does |
| --- | --- | --- |
| `POST /api/orders/:id/status` | Restaurant, assigned rider, admin | Moves an order to its next status |
| `GET /api/riders/:id/offers` | The rider themselves | Lists open or past delivery offers |
| `GET /api/orders/:id` | Customer, restaurant, assigned rider, admin | Reads an order |
| `POST /api/payments/webhook` | Payment provider, signed and timestamped with `X-Signature` | Applies a payment event exactly once |
| `POST /api/eval/actors` | Evaluator with `X-Eval-Secret`, off by default | Returns ready-made riders, restaurants, customers and an admin near a place |

```bash
curl -X POST http://localhost:5000/api/orders/$ORDER_ID/status \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status": "PREPARING"}'
```

See [backend/docs/api-contracts.md](backend/docs/api-contracts.md) for roles, request and response examples, errors, retry behaviour, evaluation mode and known limitations.

## Customer Support

`POST /api/support/ask` answers a signed-in customer's question about their orders, using only data the backend holds.

```bash
curl -X POST http://localhost:5000/api/support/ask \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message": "When will my order arrive?", "orderId": "<order UUID>"}'
```

```json
{
  "status": "ok",
  "data": {
    "support": {
      "intent": "ETA",
      "answer": "A reliable arrival time is currently unavailable because the rider's last position is too old. Order TM-MJN2K1-A1B2C3 has a rider assigned. Your rider, Asha, has not picked it up yet.",
      "source": "DETERMINISTIC",
      "needsClarification": false
    }
  }
}
```

The response is shortened here. Intents are `ORDER_STATUS`, `RIDER_LOCATION`, `DELIVERY_DELAY`, `ETA`, `PAYMENT`, `CANCELLATION`, `RESTAURANT_STATUS`, `GENERAL_SUPPORT` and `UNKNOWN`.

It works without an AI provider: keywords choose the intent and the backend writes the answer. With `AI_SUPPORT_PROVIDER=anthropic`, a model and a key, Claude chooses the intent and the connecting words, but every fact is still a sentence written by the backend. If the AI fails, the answer falls back to the version without AI.

See [backend/docs/support-api.md](backend/docs/support-api.md) for all fields, errors, privacy notes and limitations.

## Production Scripts

```bash
npm run build:frontend   # Builds frontend static assets into frontend/dist
npm run start:backend    # Starts backend without watch mode
```
