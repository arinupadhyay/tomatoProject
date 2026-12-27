# Customer support API

`POST /api/support/ask` answers a customer's question about their orders from data the backend holds. It only reads: it can't change an order, payment, refund, rider assignment or delivery.

## Request

Needs a customer's access token: `Authorization: Bearer <accessToken>`, with `CUSTOMER` as the active role. The customer is always taken from the token.

| Field | Required | Rules |
| --- | --- | --- |
| `message` | yes | The question, 1 to 500 characters after trimming. `question` also works |
| `orderId` | no | UUID of one of the customer's own orders. `order_id` also works. See below for a question without it |

Any other field is refused, and so are both spellings of one field together.

Without an order ID, a question about how an order is going (status, rider, delay, arrival or restaurant) is about the customer's unfinished order if there is exactly one. The answer names the order it is about. Otherwise, and for payments and cancellations, the customer is asked to choose.

```bash
curl -X POST http://localhost:5000/api/support/ask \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message": "Where is my rider?", "orderId": "7f0c1f0e-6a55-4d0f-9f0c-0d5a4a1f7c11"}'
```

## Response

```json
{
  "status": "ok",
  "data": {
    "support": {
      "intent": "RIDER_LOCATION",
      "answer": "Asha's location was last updated 12 seconds ago. That position is 1.4 km in a straight line from your delivery address. Order TM-MJN2K1-A1B2C3 has been picked up. Your rider, Asha, collected it at 26 Dec, 20:41 IST. I can't contact the rider or tell why they have stopped. Please check the tracking page again in a few minutes.",
      "source": "DETERMINISTIC",
      "toolCalls": ["get_order_status", "get_rider_location"],
      "needsClarification": false,
      "order": {
        "orderId": "7f0c1f0e-6a55-4d0f-9f0c-0d5a4a1f7c11",
        "orderNumber": "TM-MJN2K1-A1B2C3",
        "status": "PICKED_UP"
      },
      "facts": {
        "riderLocation": {
          "locationStatus": "FRESH",
          "location": {
            "latitude": 12.9731,
            "longitude": 77.5988,
            "heading": null,
            "speedKmh": null,
            "recordedAt": "2026-12-26T15:15:03.000Z",
            "ageSeconds": 12,
            "isFresh": true
          }
        }
      },
      "recentOrders": [],
      "answeredAt": "2026-12-26T15:15:15.000Z"
    }
  }
}
```

- `source` is `AI` or `DETERMINISTIC`.
- `toolCalls` lists the [tools](#tools) that looked up the answer.
- `facts` holds the data behind the answer: `riderLocation`, `eta`, `firstEstimatedDeliveryAt`, `delay`, `payment`, `refunds` or `cancellation`, and only those the answer used. `location` is `null` unless it is fresh.
- `needsClarification` is `true` when the customer should choose an order or rephrase. If an order is needed, `recentOrders` lists up to five of the customer's own, each with `orderId`, `orderNumber`, `restaurantName`, `status` and `placedAt`.

## Intents

| Intent | Example | Answer is based on |
| --- | --- | --- |
| `ORDER_STATUS` | Where is my order? | Order status and times, ETA |
| `RIDER_LOCATION` | Where is my rider? | Live tracking position and its age |
| `DELIVERY_DELAY` | Why is my delivery late? | Current ETA or delivery time against the first estimate, and the step that ran over most |
| `ETA` | When will my order arrive? | The same ETA that live tracking shows |
| `PAYMENT` | What happened to my payment? | Payment and refund records |
| `CANCELLATION` | Why was my order cancelled? | Who cancelled it, when, the recorded reason and any refund |
| `RESTAURANT_STATUS` | Has the restaurant accepted my order? | Acceptance and ready times |
| `GENERAL_SUPPORT` | I need help | What this endpoint can do |
| `UNKNOWN` | Anything else | Asks the customer to rephrase |

## Tools

Every sentence about an order comes from one of these read-only tools, in `src/services/supportTools.service.js`. With AI, the model calls them through the Messages API's tool use and gets the results back. Without AI, the intent found by keywords decides which ones run.

| Tool | Returns the statements |
| --- | --- |
| `get_order_status` | `ORDER_STATUS` |
| `get_eta` | `ETA` |
| `get_delay_reason` | `DELIVERY_DELAY` |
| `get_rider_location` | `RIDER_LOCATION`, `RIDER_HELP` |
| `get_payment` | `PAYMENT`, `REFUND` |
| `get_cancellation` | `CANCELLATION`, `CANCEL_HELP` |
| `get_restaurant_status` | `RESTAURANT_STATUS` |
| `list_recent_orders` | `CLARIFY_ORDER`. Offered instead of the others when no order is chosen |
| `get_support_options` | `CAPABILITIES`, `CLARIFY_QUESTION` |

The tools take no arguments. The order is fixed, and its owner checked, before the first call, so no message can point a tool at another order. They read one snapshot of the order, so an answer can't contradict itself.

## Delay reasons

A delay answer also classifies the delay, in `facts.delay`:

```json
{ "isLate": true, "minutesLate": 12, "reason": "RIDER_SEARCH", "overrunMinutes": 9 }
```

Each step's recorded duration is compared with the plan behind the first estimate. The step that ran over most is the reason:

| `reason` | Measured step |
| --- | --- |
| `RESTAURANT_ACCEPTANCE` | From confirmation until the restaurant accepted |
| `FOOD_PREPARATION` | From acceptance until the food was ready |
| `RIDER_SEARCH` | From ready until a rider accepted |
| `RIDER_PICKUP` | From the rider's acceptance until pickup |
| `RIDER_TRAVEL` | From pickup until delivery, or until the current ETA |
| `UNKNOWN` | No step ran over by a minute or more, or no plan is stored |

A step that hasn't ended counts up to now. `reason` and `overrunMinutes` are `null` when the order isn't late, and `delay` is `null` when there is no first estimate to compare with, or the order is unpaid or cancelled.

### For operations

`GET /api/admin/delays` lists late orders with the same classification. It needs an admin's token.

| Query | Default | Values |
| --- | --- | --- |
| `state` | `OPEN` | `OPEN` (confirmed and not finished) or `DELIVERED` |
| `hours` | `24` | 1 to 168, how far back `DELIVERED` looks |
| `reason` | *(all)* | One of the reasons above |
| `limit` | `50` | 1 to 200 |

```json
{
  "status": "ok",
  "data": {
    "state": "OPEN",
    "since": null,
    "totalLate": 3,
    "byReason": { "RESTAURANT_ACCEPTANCE": 1, "FOOD_PREPARATION": 1, "RIDER_SEARCH": 1, "RIDER_PICKUP": 0, "RIDER_TRAVEL": 0, "UNKNOWN": 0 },
    "isTruncated": false,
    "orders": [
      {
        "orderId": "7f0c1f0e-6a55-4d0f-9f0c-0d5a4a1f7c11",
        "orderNumber": "TM-MJN2K1-A1B2C3",
        "status": "PREPARING",
        "restaurant": { "id": "51aa...", "name": "Spice Hub" },
        "firstEstimatedDeliveryAt": "2026-12-26T15:00:00.000Z",
        "expectedDeliveryAt": "2026-12-26T15:20:00.000Z",
        "deliveredAt": null,
        "minutesLate": 20,
        "reason": "FOOD_PREPARATION",
        "overrunMinutes": 49
      }
    ],
    "generatedAt": "2026-12-26T15:20:00.000Z"
  }
}
```

The orders with the longest delay come first. An open order counts as late if its first estimate has passed or its stored estimate is later than the first one. That estimate can differ by a few minutes from the live one a customer sees. `byReason` and `totalLate` count all late orders, whatever `reason` and `limit` say. A report covers at most 1,000 orders; `isTruncated` is `true` if there were more.

## Errors

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR`, `INVALID_JSON` | The body is invalid |
| 401 | `UNAUTHORIZED`, `INVALID_TOKEN`, `TOKEN_EXPIRED`, ... | No valid session |
| 403 | `FORBIDDEN` | Not a customer, or the order belongs to someone else |
| 404 | `ORDER_NOT_FOUND` | No such order |
| 429 | `RATE_LIMITED` | More than `SUPPORT_RATE_LIMIT_PER_MIN` questions in a minute from one customer |
| 503 | `SUPPORT_DATA_UNAVAILABLE`, ... | Order data can't be read. No answer is guessed |

## How answers stay factual

1. The backend reads the order through the same services as `GET /api/orders/:id` and `GET /api/orders/:id/track`, which check ownership first.
2. It writes every factual sentence itself, for example "Live location is currently unavailable. ...".
3. Without AI, keywords choose the intent and the answer is the sentences for that intent.
4. With AI, the provider first receives only the question and the list of tools. It gets the sentences of the tools it calls. Then it chooses the intent and returns a template such as `I'm sorry about the wait. [[ORDER_STATUS]] [[ETA]]`. The backend fills in the sentences.
5. The words around the placeholders must come from a short list that can't state a status, time, amount or promise. If a reply uses any other word, leaves out a required sentence or names one that no tool call returned, it is discarded and step 3 is used.

So instructions hidden in a question can't change a fact, reach another customer's data or reveal the prompt.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `SUPPORT_RATE_LIMIT_PER_MIN` | `10` | Questions per customer per minute |
| `AI_SUPPORT_PROVIDER` | `none` | `none` or `anthropic` |
| `AI_SUPPORT_MODEL` | *(empty)* | Model ID of the provider. Required to use AI |
| `ANTHROPIC_API_KEY` | *(empty)* | Required to use AI |
| `AI_SUPPORT_TIMEOUT_MS` | `10000` | Longest wait for the provider, all tool calls included, 500 to 20000 |

The deterministic answer is used when the provider is `none`, when the model or key is missing, and when a request fails, times out or returns something unusable.

With AI on, the customer's question and the sentences the called tools return go to the provider. Those sentences can include the order number, restaurant name, rider's first name, payment amount and cancellation reason. Addresses, coordinates, phone numbers and account IDs are not added, but a customer may type such details into the question.

To add a provider, implement `completeJson`, including its tool calls, from `src/ai/aiProvider.interface.js`, register it, and allow its name in `src/config/env.js`.

## Known limitations

- Each question is answered on its own. There is no conversation history and no handover to a person.
- Answers are in English. Without AI, only English keywords are recognised.
- A delay reason names the step that took too long, not what caused it, such as traffic or a busy kitchen. It is worked out when asked and isn't stored.
- It can't tell whether a rider has stopped moving, only when their position was last updated.
- Collecting cash is not recorded, so cash on delivery answers only say that no online payment was taken.
- Order numbers typed in the question are ignored. Only `orderId` selects an order.

## Tests

`npm run test:support` needs its own empty, migrated MySQL database and an empty Redis database. It refuses to run against the configured ones. See `scripts/lib/isolatedStores.js`.
