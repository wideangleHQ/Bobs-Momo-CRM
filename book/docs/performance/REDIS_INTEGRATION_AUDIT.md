# Redis integration audit

Bob's Momo CRM, 29 November 2026. Written before any source change. Related:
[implementation log](REDIS_IMPLEMENTATION_LOG.md), [deployment guide](REDIS_DEPLOYMENT_GUIDE.md),
[performance results](REDIS_PERFORMANCE_RESULTS.md).

## 1. What exists today

**Client.** One global `RedisService` (`apps/api/src/common/redis/redis.service.ts`, registered
by `RedisModule` in `app.module.ts`). It holds one `ioredis` 5 client per API process, created
in the constructor when `REDIS_URL` is set.

| Setting | Current value | Effect |
|---|---|---|
| `lazyConnect` | `false` | Connects as soon as the service is constructed |
| `enableOfflineQueue` | `false` | A command sent while disconnected fails at once instead of waiting |
| `maxRetriesPerRequest` | 2 | |
| Reconnect strategy | ioredis default (`min(times × 50, 2000)` ms, forever) | |
| Connect / command timeout | None | A half-open connection can hang a request |
| Event logging | `error` only, at warn level; no connect, ready, close or reconnect | |
| Startup check | None | The API starts and reports ready whether or not Redis answers |
| Shutdown | `quit()` in `onModuleDestroy`; `main.ts` calls `enableShutdownHooks()` | Good |
| TLS | Not configured, but ioredis switches to TLS for a `rediss://` URL on its own | Works with Upstash as is |

**Without `REDIS_URL`** the service falls back to a bounded in-process `Map` (5,000 entries) with
the same `get`/`set`/`incr`/`del` API. The code comment already warns that with more than one
process every guarantee becomes per process.

**On a Redis error** every method swallows it: `get` returns `null`, `set`, `del` and `incr` do
nothing (`incr` returns 0). The in-process map is **not** used once a client exists, so there is
no silent switch to process-local state after a failure.

**API surface used:** `get`, `set` (with `EX`), `incr` (INCR then EXPIRE when the count is 1),
`del`, `ping`. No pub/sub, streams, Lua or locks.

**Environment:** `REDIS_URL` is optional (`config/env.ts`). There is no required flag and no key
prefix. `apps/api/.env` (local) has **no** `REDIS_URL`, so local development runs on the
in-process map today. `.env.example` points at `redis://localhost:63790`, the existing
`docker-compose.yml` Redis service (Redis 7, no persistence, host port 63790).

**Health:** `GET /health/healthz` is liveness only. `GET /health/readyz` pings Postgres and Redis
and **always answers HTTP 200**: `status` is `degraded` when the database is down, and Redis
down is reported but never affects status. Railway's deploy healthcheck uses `/readyz`
(`railway.json`, one replica).

**Scheduled jobs** use Postgres advisory locks on a dedicated connection
(`common/jobs/advisory-lock.service.ts`). Redis is not involved and must stay that way.

## 2. Every Redis use

| # | Functionality | Service / file | Key pattern | TTL | When Redis fails | Process-local fallback safe? | Shared Redis needed with >1 replica? |
|---|---|---|---|---|---|---|---|
| 1 | Dashboard cache (serve-stale, Phase 2) | `modules/analytics/analytics.service.ts` `dashboard()` | `analytics:dash2:{variant}:{outletHash}:{businessDate}` | 300 s stored; fresh 60 s | Miss → rebuilt from Postgres; write ignored | Yes (time-based, keyed by permission variant, outlet set and date) | No; only efficiency |
| 2 | Access context (permissions per account) | `common/access/access.service.ts` | `access:ctx:{userId}` | 60 s; deleted on every access change | Miss → read from Postgres. A failed delete leaves the old entry until its TTL | **No.** `forget()` clears only the local map, so another replica keeps old grants up to 60 s | **Yes** (security: revocation must reach every replica) |
| 3 | Active outlet ids (OutletGuard) | `common/outlets/outlet-cache.service.ts` | `outlets:active` | 300 s; deleted on outlet change | Miss → Postgres | Yes; the 5-minute delay is accepted in the code | No |
| 4 | Idempotency replay | `common/idempotency/idempotency.service.ts` (inventory, purchase, sales, workforce controllers) | `idem:{route}:{userId}:{key}` | 24 h | Read error = "no record": the write runs without replay protection; failed store ignored. **Documented business decision** ("a kitchen that cannot record stock is worse than a rare duplicate row") | **No.** A retry that reaches another replica is executed again | **Yes** |
| 5 | Refresh-token replay window | `modules/auth/auth.service.ts` `refresh()` | `auth:rot:{sha256(refresh token)}` | 5 s | Postgres stays authoritative (atomic rotation statement). Without the replay entry, a second tab's simultaneous refresh is treated as **reuse**: family revoked, user signed out. Fails closed | **No.** Two tabs hitting two replicas sign the user out | **Yes** |
| 6 | Sign-in limit per IP address | `auth.service.ts` `assertIpNotLimited`, `noteIpFailure` | `auth:ipfail:{ip}` | 15 min window | Fails open (counter reads 0). The per-account lockout lives in Postgres and still applies | Per process the limit is multiplied by the replica count | Yes, for an exact limit |
| 7 | Public game config cache | `modules/crm/game.service.ts` `publishedGame()` | `crm:game:config:{slug}` | 600 s; deleted on publish | Miss → Postgres | Yes | No |
| 8 | Public game rate limits | `game.service.ts` `rateLimit()` | `crm:rl:{config\|session\|play\|…}:{ip}:{bucket}` | Window length | Fails open (documented: the customer site must not go down with the cache). Read-modify-write is not atomic (documented overshoot) | Per process the limit is multiplied | Yes, for an exact limit |
| 9 | Unread message count | `modules/messaging/messaging.service.ts` | `msg:unread:{userId}` | 15 s; deleted on new message and read | Miss → Postgres | Yes (≤ 15 s stale) | No |
| 10 | Readiness ping | `modules/health/health.controller.ts` | none | n/a | Reports `redis: down`, HTTP 200 | n/a | n/a |

The list above is complete: every `RedisService` call site in `apps/api/src` was read. The
brief's "access-context caching, idempotency, refresh coordination, dashboard" are 2, 4, 5 and 1.
Uses 3 and 6 to 9 were not in the brief.

### Categories

- **A, disposable cache:** 1, 2, 3, 7, 9. A failure costs only a database read. Use 2 is a cache
  but security-sensitive: correct only if every replica sees the same entries.
- **B, shared coordination:** 4, 5. Correct only with one shared store across processes.
- **Limiters, fail-open by design:** 6, 8. Exact only with shared state; never fail closed.

## 3. Findings

| ID | Finding | Evidence | Consequence |
|---|---|---|---|
| R-01 | Startup does not check Redis | Constructor creates the client and returns | A wrong `REDIS_URL` on Railway deploys "healthy"; categories B and the access cache then run without Redis until someone reads logs |
| R-02 | Readiness never fails | `readyz` returns 200 with `status: degraded` | Railway's deploy healthcheck passes with the database or Redis down |
| R-03 | No connect or command timeout | No `connectTimeout`/`commandTimeout` | A stalled TLS connection can hold a request until the OS times out |
| R-04 | Reconnect logging is silent | Only `error` is logged | Outages and recoveries are invisible; repeated identical errors are logged at every attempt |
| R-05 | `incr` is two commands | `INCR`, then `EXPIRE` only when the count is 1 | If the second command fails, the key never expires and that IP stays limited until someone deletes it |
| R-06 | No key namespace | Keys are bare (`idem:…`, `auth:rot:…`) | Local and production cannot share a Redis safely. Harmless while each has its own instance |
| R-07 | No production guard | Nothing stops a local `.env` from carrying the production URL | A developer API could write local test data into the production cache |
| R-08 | Idempotency has no in-flight claim (pre-existing, noted in Phase 3) | Read, run, then store | Two identical requests arriving together both execute, on one replica or several |
| R-09 | Two cache keys hold sensitive values | `auth:rot:*` holds a token pair for 5 s; `idem:*` holds responses | Must never be logged (they are not today) |

## 4. Decisions for the implementation

1. **One client per process stays** (`RedisService`, ioredis, already a dependency). No new
   dependency, no REST client.
2. **`REDIS_REQUIRED`** defaults to `true` in production and staging and `false` elsewhere, so the
   existing local setup (no `REDIS_URL`) keeps working. When required:
   - a missing `REDIS_URL` is a configuration error at boot;
   - the API waits for the first connection at startup and refuses to start if it fails;
   - readiness answers 503 while Redis is down;
   - the in-process map is never used.
3. **Per-feature failure policy stays as designed** (section 2). In particular the idempotency
   fail-open is a recorded business decision, so it is **kept and raised for approval** rather
   than changed (section 5).
4. **`REDIS_KEY_PREFIX`** prepends a namespace to every key through ioredis `keyPrefix`. Default:
   empty, so existing keys and TTLs are untouched. The production value `bobs-momo:prod` makes
   existing production keys unreachable once: at most 24 h of idempotency records and a few
   minutes of caches. No key is deleted, no flush.
5. **Guards against crossing environments:** a non-production `NODE_ENV` refuses a prefix ending
   in `:prod`, and production refuses one ending in `:local`.
6. **R-05 fixed** inside `RedisService.incr` (atomic `SET NX EX` + `INCR` in one `MULTI`).
   Behaviour otherwise identical.
7. **Readiness** returns 503 when Postgres is down or required Redis is down; the body shape is
   unchanged.
8. **Postgres advisory locks are not touched.**
9. **Local Redis:** extend the existing `docker-compose.yml` service rather than adding a second
   file: bind to `127.0.0.1:6379`, `maxmemory-policy noeviction` (the store holds idempotency
   and refresh-replay entries, which must not be evicted silently; every key has a TTL, so
   memory stays bounded).

## 5. Needs your decision (not implemented)

| Item | Today | Options |
|---|---|---|
| Idempotency when Redis is down (use 4) | Write proceeds without replay protection (deliberate) | Keep; or refuse key-carrying writes with 503 while Redis is down |
| Concurrent duplicate requests (R-08) | Both run | Add an in-flight claim (`SET NX` before running, replay or 409 for the second). Changes idempotency semantics, so it needs approval |
| Game rate limits (use 8) | Non-atomic, documented overshoot | Switch to the atomic `incr` once approved |

## 6. Deployment facts

- **Railway:** Dockerfile build (`apps/api/Dockerfile`), Node 22 runtime, one replica, healthcheck
  `/api/v1/health/readyz` with 60 s timeout, restart on failure up to 3 times. **The region is not
  in the repository**, so the Upstash region decision is pending (INF-001 since Phase 2).
- **Supabase:** Singapore (`ap-southeast-1`). If Railway turns out to run in Singapore, pick
  Upstash `ap-southeast-1`; otherwise pick the Upstash region nearest Railway's, since every
  Redis command is a round trip from the API.
- **Vercel:** never needs Redis; nothing Redis-related goes to the web app.
