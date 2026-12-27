# Deploying the backend

This is for a live server used for the internship evaluation: `NODE_ENV=staging`, with simulated payments and routes. `NODE_ENV=production` refuses both, so it can't be used until a real payment provider exists.

## What the host needs

- One **Node.js 22** process that is always on. Hosts that stop idle or serverless processes don't work: the dispatch, refund and routing workers run inside it.
- **MySQL 8**, **MongoDB** and **Redis**, reachable from the server. The server doesn't start without MySQL, and ordering and dispatch don't work without the other two.
- HTTPS, usually from the host's proxy. The proxy must not buffer responses, or live tracking arrives late.

Run exactly one process: the simulated payment provider keeps its data in memory.

| Step | Command, in `backend/` |
| --- | --- |
| Build | `npm ci --include=dev && npx prisma generate` |
| Before each start of a new version | `npx prisma migrate deploy` |
| Start | `npm start` |
| Health check | `GET /api/health` |

`--include=dev` is needed because the Prisma command that applies migrations is a development dependency.

## Settings

Set these at the host, not in a file in the repository.

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `staging` |
| `DATABASE_URL` | `mysql://USER:PASSWORD@HOST:3306/DATABASE` |
| `MONGODB_URI` | The connection string, with a database name |
| `REDIS_URL` | `redis://...`, or `rediss://...` for TLS |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Two different random values of at least 32 characters |
| `JWT_ACCESS_EXPIRES_IN` | `2h`, so that evaluation tokens outlast a long run |
| `PAYMENT_PROVIDER` | `mock_gateway` |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test`, the brief's test secret. It is public, so only for the evaluation |
| `ROUTING_PROVIDER` | `mock_routing` |
| `EVAL_MODE_ENABLED` | `true` during the evaluation only |
| `EVAL_SECRET` | Leave it out |
| `RIDER_LOCATION_TTL_SEC` | `60`, as in the brief |
| `API_RATE_LIMIT_PER_MIN` | `6000`, also the default. See [Rate limits](#rate-limits) |
| `TRUST_PROXY` | The number of proxies in front of the server, usually `1` |
| `CLIENT_URL` | The frontend's address, if there is one |

`PORT` is usually set by the host. This prints a random secret:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

The server refuses to start, and says why, if

- `NODE_ENV` is not `development`, `test`, `staging` or `production`,
- `PAYMENT_PROVIDER` or `ROUTING_PROVIDER` is not one it knows,
- `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` or `PAYMENT_WEBHOOK_SECRET` is missing,
- in staging and production, a JWT secret is shorter than 32 characters, still the example, or the same as the other one, or
- in production, payments or routes are simulated or evaluation mode is on.

**While evaluation mode is on, anyone who knows the address can get test accounts.** They are ordinary customers, restaurants and riders, never admins. Use databases that hold nothing else, and set `EVAL_MODE_ENABLED=false` afterwards.

## Migrating a database that already has data

`20261227120000_widen_order_address_snapshot` makes a column of `orders` longer (500 to 1000 characters). It must be applied before the new code starts. On an empty database, only step 3 is needed.

`DATABASE_URL` decides which database these commands use, from the terminal or else from `backend/.env`. Each Prisma command prints the database name and host first. Stop the server before the backup, so that no order is missing from it.

**1. Back up.** `-p` asks for the password. The file contains personal data: keep it out of the repository.

```bash
mysqldump --host=HOST --port=3306 --user=USER -p --single-transaction --no-tablespaces --set-gtid-purged=OFF --routines --triggers --result-file=tomato-backup.sql DATABASE
```

The last line of the file must start with `-- Dump completed`. The command is the same in Bash and PowerShell. To be sure that the backup works, restore it into a new, empty database:

```bash
mysql --host=HOST --port=3306 --user=USER -p NEW_EMPTY_DATABASE -e "source tomato-backup.sql"
```

**2. Check what is missing.** This changes nothing. With missing migrations it ends with exit code 1.

```bash
npx prisma migrate status
```

Continue only if the one listed migration is `20261227120000_widen_order_address_snapshot`, or if you expect the others too.

**3. Migrate, then check again.** The second command must say `Database schema is up to date!`.

```bash
npx prisma migrate deploy
npx prisma migrate status
```

**Going back:** older code works with the longer column, so leave it. Making it shorter again would cut addresses or fail. Never use `prisma migrate reset` or `prisma db push` here.

## The first admin

Evaluation doesn't need an admin. Real restaurants and riders do, because an admin approves them. Run this once in a shell on the server, or anywhere with its `DATABASE_URL`:

```bash
npm run admin:create -- --email you@example.com --phone +919800000000 --name "Your Name"
```

It shows the database and asks for its name, then twice for a password of at least 14 characters, without showing it. It refuses if there already is an admin, or if the email address or phone number belongs to an account. There is no default password and no HTTP route for this.

Without a terminal, add `--confirm-database DATABASE` and give the password as the only line of standard input.

## Rate limits

| Requests | Limit per IP address |
| --- | --- |
| All of `/api` | `API_RATE_LIMIT_PER_MIN` per minute |
| `POST /api/auth/register`, `/login` and `/refresh` together | 20 per 15 minutes, not a setting |

Above a limit the answer is 429 `RATE_LIMITED` with a `Retry-After` header. The counts are in Redis, so all processes share them and a restart doesn't reset them.

**Load from one address:** 100 riders who each send a position every 5 seconds are 1,200 requests per minute, and orders, offers and tracking come on top. The default of 6,000 leaves room for that, even if everything comes from one IP address, as long as each rider looks for offers every 2 seconds or less often. **It is too low for faster polling:** 100 riders who ask every second use 6,000 requests for that alone, and the rest get 429. If the load test may poll that fast from one address, set `API_RATE_LIMIT_PER_MIN` to `30000`. The sign-in limit is separate and still shows rate limiting.

**Showing it live.** The 21st sign-in request within 15 minutes is refused. The requests have no body, so the first 20 answer 400. Afterwards you can't sign in from the same address for up to 15 minutes, but tokens you already have still work.

```bash
URL=https://YOUR-SERVER
for i in $(seq 1 21); do curl -s -o /dev/null -w "%{http_code}\n" -X POST "$URL/api/auth/login"; done
curl -i -X POST "$URL/api/auth/login"
```

```powershell
$Url = 'https://YOUR-SERVER'
1..21 | ForEach-Object { curl.exe -s -o NUL -w '%{http_code}\n' -X POST "$Url/api/auth/login" }
curl.exe -i -X POST "$Url/api/auth/login"
```

The general limit, with 6,100 requests in one go. About 6,000 answer 200 and the rest 429, if all arrive within a minute. Your address is then refused for the rest of the minute:

```bash
curl -s -o /dev/null -w "%{http_code}\n" --parallel --parallel-max 100 "$URL/api/health?n=[1-6100]" | sort | uniq -c
```

```powershell
curl.exe -s -o NUL -w '%{http_code}\n' --parallel --parallel-max 100 "$Url/api/health?n=[1-6100]" | Group-Object | Select-Object Count, Name
```

`npm run test:rate-limit` checks both limits with two server processes that share one Redis.

## Checking the live server

1. `GET /api/health` shows MySQL, MongoDB and Redis as connected.
2. `GET /docs` shows the API reference.
3. `POST /api/eval/actors` returns actors with tokens.
4. Follow the [walkthrough in the README](../../README.md#demonstrating-the-order-journey) once with the live address.
