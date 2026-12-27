# Customer addresses API

`GET` and `POST /api/addresses` let a customer list and save delivery addresses. An order needs the ID of a saved one.

Both need a customer's access token: `Authorization: Bearer <accessToken>`, with `CUSTOMER` as the active role. The owner is always taken from the token. Customers only ever see their own addresses, and there is no way to name another customer.

## POST /api/addresses

| Field | Required | Rules |
| --- | --- | --- |
| `label` | yes | 1 to 60 characters, such as `Home` |
| `addressLine1` | yes | 3 to 255 characters |
| `city`, `state` | yes | 2 to 80 characters each |
| `postalCode` | yes | A string of 3 to 20 characters |
| `latitude` | yes | Number from -90 to 90 |
| `longitude` | yes | Number from -180 to 180 |
| `recipientName` | no | 1 to 120 characters, or `null` |
| `phone` | no | 7 to 15 digits, not starting with 0, with an optional leading `+`, or `null`. Shown to the rider while they deliver an order to this address |
| `addressLine2` | no | 1 to 255 characters, or `null` |
| `isDefault` | no | `true` or `false` |

Text is trimmed before it is checked. Any other field, such as `userId`, is refused. Coordinates are stored with 6 decimals. They decide the delivery distance and fee, and the server doesn't check that they match the written address.

```bash
curl -X POST http://localhost:5000/api/addresses \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -d '{"label": "Home", "addressLine1": "12 Lake Road", "city": "Gorakhpur", "state": "Uttar Pradesh", "postalCode": "273001", "latitude": 26.7651, "longitude": 83.3789}'
```

The answer is 201:

```json
{
  "status": "ok",
  "data": {
    "address": {
      "id": "3f6b...",
      "label": "Home",
      "recipientName": null,
      "phone": null,
      "addressLine1": "12 Lake Road",
      "addressLine2": null,
      "city": "Gorakhpur",
      "state": "Uttar Pradesh",
      "postalCode": "273001",
      "latitude": 26.7651,
      "longitude": 83.3789,
      "isDefault": true,
      "createdAt": "2026-12-27T11:30:00.000Z",
      "updatedAt": "2026-12-27T11:30:00.000Z"
    }
  }
}
```

- The first address is always the default. Later, `"isDefault": true` makes the new address the default instead of the old one.
- A customer can save 20 addresses.
- There is no idempotency key, so sending the same request twice saves two addresses.

## GET /api/addresses

Returns `{ "status": "ok", "data": { "addresses": [...] } }` with all of the customer's addresses in the form above: the default first, then the newest. The list is empty if there are none.

## Ordering with a saved address

Send the address `id` as `deliveryAddressId` to `POST /api/orders/quote` or `POST /api/orders`. The default is not chosen automatically. The order keeps its own copy of the address and coordinates. An address of another customer is refused with 403 `FORBIDDEN`, and an unknown one with 404 `ADDRESS_NOT_FOUND`.

The customers from `POST /api/eval/actors` already have an address. They can use these endpoints too.

## Errors

| Status | Code | When |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | A field is missing, invalid or unknown |
| 401 | `UNAUTHORIZED`, `INVALID_TOKEN`, `TOKEN_EXPIRED`, `SESSION_REVOKED` | No valid session |
| 403 | `FORBIDDEN` | The active role isn't `CUSTOMER` |
| 409 | `ADDRESS_LIMIT_REACHED` | The customer already has 20 addresses |
| 429 | `RATE_LIMITED` | More than `API_RATE_LIMIT_PER_MIN` requests (6,000 by default) in a minute from the IP address |

## Limitations

Addresses can't be edited or deleted through the API yet.

## Tests

`npm run test:addresses` needs the same stores as `npm run test:order-journey`. The README has the setup commands for Bash and PowerShell.
