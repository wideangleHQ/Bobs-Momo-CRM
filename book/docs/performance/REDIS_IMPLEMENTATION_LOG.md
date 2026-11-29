# Redis implementation log

Bob's Momo CRM, 29 to 30 November 2026. Local implementation only; nothing was deployed and no
production system was contacted. Audit: [REDIS_INTEGRATION_AUDIT.md](REDIS_INTEGRATION_AUDIT.md).

## Files

| File | Change |
|---|---|
| `apps/api/src/config/env.ts` | `REDIS_REQUIRED`, `REDIS_KEY_PREFIX`; new `redisConfig()` validation |
| `apps/api/src/common/redis/redis.service.ts` | Connection lifecycle, timeouts, backoff, state, prefix, required mode, atomic `incr` |
| `apps/api/src/modules/health/health.controller.ts` | `readyz` answers 503 when not ready; same body |
| `docker-compose.yml` | Redis on `127.0.0.1:6379`, `maxmemory 128mb`, `noeviction` |
| `.env.example` | Redis section with placeholders only |
| `README.md`, `book/src/08-repository-and-local-setup.md`, `book/src/09-environments-and-configuration.md` | Port 63790 → 6379, new variables, troubleshooting line |
| `apps/api/test/redis.test.ts` (new) | 23 tests: configuration, lifecycle, TLS, auth failure, cache, namespaces, coordination, readiness |
| `apps/api/test/redis-coordination.e2e.test.ts` (new) | 4 tests: two full API instances sharing one Redis |

No dependency added: `ioredis` 5 was already installed and handles `rediss://` (TLS) natively.
No REST client, no second Redis client, no change to any caller of `RedisService`.

## 1. Environment validation (`redisConfig()`)

| Rule | Behaviour |
|---|---|
| `REDIS_REQUIRED` unset | `true` when `NODE_ENV` is `production` or `staging`, else `false` |
| Required and no `REDIS_URL` | Boot error: `REDIS_URL is not set and REDIS_REQUIRED is true` |
| URL not `redis://` or `rediss://`, or unparsable | Boot error naming the scheme, never the URL |
| Production with plain `redis://` to a non-local host | Boot error: must use `rediss://` |
| Prefix ending `:prod` outside production | Boot error (keeps a laptop out of production keys) |
| Prefix ending `:local` in production | Boot error |
| Prefix | Trailing colons trimmed, one `:` appended; empty keeps the original bare keys |
| Logged target | `host:port` only; the password never appears in a log or error |

## 2. `RedisService`

- **One client per process**, created by Nest's singleton provider; `lazyConnect: true` so
  nothing connects until `onModuleInit` (tests and scripts that only import the module do not
  connect).
- **Startup:** connects and PINGs within 10 s. When required, failure throws
  `Redis is required but <host:port> is unreachable: <reason>` and the app does not start;
  when optional, it logs a warning and keeps retrying in the background.
- **Timeouts:** connect 5 s, command 2 s. A command that times out is reported to the caller as a
  miss, which every caller already handles.
- **Reconnect:** 1 s, 2 s, 4 s … capped at 30 s, forever, stopped at shutdown.
  `enableOfflineQueue: false` makes commands fail fast while disconnected instead of piling up.
- **State and logs:** `connecting → ready → reconnecting → closed`. Logs "connected",
  "connection lost", "reconnecting in N s", "reconnected", "connection closed", and each distinct
  error once (repeated identical errors during an outage are not re-logged). Authentication
  errors are reported as "authentication failed (check the password in REDIS_URL)".
- **No unhandled `error` events** (a listener is always attached).
- **Shutdown:** `QUIT` with a 2 s limit, then a hard disconnect.
- **Connection name** `bobs-momo-api`, visible in `CLIENT LIST`.
- **In-process map** only when there is no `REDIS_URL` (never in required mode, never after a
  failure).
- **`incr`** is now `MULTI { SET key 0 EX ttl NX; INCR key }`: one round trip instead of two,
  and a counter can no longer be left without an expiry (audit finding R-05). Same return values.

## 3. Readiness

`GET /api/v1/health/readyz` returns **503** when Postgres is down, or when Redis is down and
required. The body is unchanged (`status`, `db`, `redis`, `version`). `GET /health/healthz`
still never checks dependencies. Because Railway runs the readiness check at deploy time, a
wrong or missing production `REDIS_URL` now fails the deploy (the app refuses to start) instead
of going live without Redis.

## 4. Failure policy per feature (unchanged by design)

| Feature | Redis unavailable at runtime |
|---|---|
| Dashboard, outlets, game config, unread count caches | Miss → Postgres |
| Access context | Miss → Postgres. Shared Redis makes an invalidation reach every replica at once |
| Idempotency | Write proceeds without replay protection (recorded business decision; see audit §5) |
| Refresh replay window | Concurrent legitimate refresh is treated as reuse: family revoked, user signs in again (fails closed) |
| Sign-in IP limit, game limits | Fail open; the per-account lockout in Postgres still applies |
| Scheduled jobs | Postgres advisory locks; Redis not involved |

## 5. Tests

**Baseline** (before any change; isolated DB, WSL Redis 7.0.15 on 63790): API 495 pass,
11 skip, 9 fail. All 9 are in `notifications.e2e` (dispatcher 4, inbox 3, preferences 1,
low-stock digest 1).

**New tests:**

| Suite | Result |
|---|---|
| `redis.test.ts` with plain, password-protected and TLS test servers | 23/23 pass (3 consecutive runs of the core set: 17/17 each) |
| `redis-coordination.e2e.test.ts` (two API instances) | 4/4 pass |
| Same refresh test **without** shared Redis (negative control) | Fails: the second tab gets 401. Confirms the test depends on shared Redis |
| Redis-relevant suites together (redis ×2, dashboard-cache, login-rate-limit, crm, auth, auth-refresh, access-control) | 87 pass, 5 skip, 0 fail |

What the new tests cover:
- **Configuration:** required in production, invalid URL, wrong scheme, plain `redis://` refused
  in production, no password in errors, namespace guards, backoff.
- **Lifecycle:** connect, required-and-unreachable fails within 12 s and stops retrying,
  optional-and-unreachable misses fast with no local copy, wrong password reported as
  authentication without the password, **TLS with certificate verification** (`rediss://`
  against a local TLS Redis; an untrusted certificate is refused), reconnect after the server
  kills the connection, shutdown closes it.
- **Cache:** hit, miss, delete, TTL expiry, namespace isolation, 50 concurrent `incr` give 1…50
  with a TTL.
- **Coordination:** idempotent replay and body-conflict across clients, per-user isolation,
  access invalidation seen by the other client, limiter counted across clients, concurrent
  refresh on two instances, reuse detection across instances, dashboard shared across instances.
- **Readiness:** 503 for required-down and DB-down, 200 when optional Redis is down.

**Full regression after the change:** API 521 pass, 11 skip, 10 fail.
- 9 are the same `notifications.e2e` tests as the baseline.
- 1 is `admin.e2e` "audit log filters by … date range": the test builds today's date in UTC and
  the server filters by the India business date. It fails between 00:00 and 05:30 IST
  regardless of this change (it failed 5 of 5 times on re-runs at 00:10 IST). Not related to
  Redis.
- An earlier full run also failed `auth-refresh` "simultaneous refreshes … all succeed" once.
  It then passed 15 of 15 times alone and in the final full run. Likely cause, in unchanged code:
  a losing request that reads the token row after the winner revoked it, but before the winner
  stored the replay entry, checks Redis only once and is treated as reuse. Refresh-token logic was
  not changed; reported as a risk.

Also passing: API typecheck, ESLint on `apps/api`, a build of `tsconfig.build.json` into a
scratch folder, shared 18/18. `docker compose config` validates the Compose file; the Docker
engine was not running, so the container itself was not started here.

## 6. Not done (needs approval or production access)

- Idempotency fail-open versus refusing writes while Redis is down; in-flight claim for
  concurrent duplicates; atomic game rate limits (audit §5).
- Any connection to Upstash or Railway.
- Retrying the replay read in the refresh reuse path (refresh-token security code).
