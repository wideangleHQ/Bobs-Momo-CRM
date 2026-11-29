# Redis performance results

Bob's Momo CRM, 30 November 2026. Isolated test database and disposable WSL Redis only; no
production system was measured.

## Summary

- **Redis does not make a single API process faster.** With Redis next to the API, requests cost
  the same as with the in-process map (within 1 to 6 ms) and run the same SQL. Its value is
  **correctness across processes**: shared replay windows, idempotency records, access
  invalidation and limits.
- **Redis far from the API makes every request slower.** A request makes 2 to 4 sequential Redis
  commands (guards read the access context and the active outlets before any work). At a
  100 ms round trip that added 210 to 420 ms per request.
- **So Upstash must be in the same region as the Railway API.** That is the one performance
  decision that matters.
- The code changes themselves do not change how many Redis commands a request makes, except
  the limiter `incr` (2 round trips → 1).

## Method

- API run from source (`bun src/main.ts`) on port 3103, pool 3, every SQL statement logged
  (`SLOW_QUERY_MS=1`), owner account.
- **SQL per request** from the API log; **Redis commands per request** from the server's
  `total_commands_processed`.
- Medians of 10 requests (1 for first-request rows), each scenario run twice; the two runs agreed
  within a few milliseconds and the table shows run 2.
- Script: session scratchpad `bench-redis.ts`, `ping-redis.ts`.
- **Modes:** `noredis` is no `REDIS_URL` (in-process map, the current local setup). `redis` is
  `REDIS_URL` set, `REDIS_REQUIRED=true`, prefix `bobs-momo:local`.
- **Latency:** `tc netem` in WSL. "DB far" delays only Postgres traffic (100 ms round trip,
  as in Phases 2 and 3). "Both far" also delays Redis by 100 ms.

## Redis connection

| Measure | No delay | 100 ms round trip |
|---|---|---|
| Connect + first PING, `redis://` | 14 ms | 519 ms |
| Connect + first PING, `rediss://` (TLS) | 41 ms | 637 ms |
| PING median, plain | 0.30 ms | 102.6 ms |
| PING median, TLS | 0.28 ms | 103.2 ms |
| API startup to ready, Redis near | 1.79 s (in-process: 1.80 s) | n/a |
| API startup to ready, Redis 100 ms away | 2.33 s (Redis connect 523 ms) | n/a |

Connecting costs about 5 round trips (TCP, the client's ready check and name), plus 1 for TLS,
once per process.

## Requests

### DB 100 ms away, Redis near (Upstash in Railway's region)

| Request | In-process | Redis | SQL (both) | Redis cmds |
|---|---|---|---|---|
| `GET /auth/me`, access context cached | 110 ms | 114 ms | 1 | 4 |
| `GET /inventory/stock` (typical list) | 112 ms | 113 ms | 2 | 2 |
| `GET /analytics/dashboard`, cache miss (build) | 1,039 ms | 1,054 ms | 11 | 4 |
| `GET /analytics/dashboard`, cache hit | 2 ms | 6 ms | 0 | 3 |
| Idempotency lookup (1 KB GET) | n/a | 0.3 ms | 0 | 1 |

### DB and Redis both 100 ms away (Upstash in a different region)

| Request | In-process | Redis | Added by Redis |
|---|---|---|---|
| `GET /auth/me`, cached | 112 ms | 530 ms | +418 ms |
| `GET /inventory/stock` | 113 ms | 326 ms | +213 ms |
| `GET /analytics/dashboard`, miss | 1,046 ms | 1,467 ms | +421 ms |
| `GET /analytics/dashboard`, hit | 2 ms | 318 ms | +316 ms |
| Idempotency lookup | n/a | 103 ms | +1 round trip |

**Database round trips avoided:** none compared with the in-process map. Both modes cache the
same things. Compared with no cache at all, the dashboard hit avoids 11 statements (about
1.0 s at this latency) and the access-context hit avoids the access query, but that saving
already exists without Redis on one process.

## Where Redis improves or worsens each workflow

| Workflow | Effect of Redis |
|---|---|
| Any authenticated request | Neutral when near; +2 to 4 round trips when far |
| Dashboard | Neutral when near; with two replicas, one build serves both |
| Refresh with several tabs, two replicas | **Fixes** false "token reuse" sign-outs (tested) |
| Idempotent retries, two replicas | **Fixes** duplicates when a retry reaches the other replica |
| Access revocation, two replicas | **Fixes** up to 60 s of old permissions on the other replica |
| Sign-in and game limits, two replicas | **Fixes** limits multiplied by the replica count |

## New bottleneck to watch

The guards' sequential Redis reads (access context, active outlets) put 2 to 4 Redis round
trips on every request. With Upstash in Railway's region (typically 1 to 2 ms) that is
negligible. With Upstash elsewhere it is not. If the region cannot match, the next step would
be a short in-process copy of the active outlet list (it changes almost never); that is not
implemented here.

## Production validation still required

- Railway's region, then Upstash created in the same region (AWS region names match:
  Supabase is `ap-southeast-1`).
- After deploy: the API log line `Redis ready in N ms` and `connected to <endpoint>:6379
  (tls=true, prefix="bobs-momo:prod:")`.
- `GET /health/readyz` → 200 with `"redis":"up"`.
- Request p95 from the Phase 2 HTTP metrics before and after: a rise of more than a few
  milliseconds per request means Redis is too far away.
