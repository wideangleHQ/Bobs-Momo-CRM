# Phase 2 implementation log

Bob's Momo CRM, 29 November 2026. Companion to
[Phase 1 audit](PHASE_1_PERFORMANCE_AUDIT.md) and [Phase 2 results](PHASE_2_PERFORMANCE_RESULTS.md).

**Measurement setup (identical before and after):** the built API (`apps/api/dist`) against
the isolated local PostgreSQL 16 test database, Linux `netem` adding 50 ms each way on the
database link (≈100 ms round trip, the figure previously measured to the Supabase pooler),
`DB_POOL_SIZE=3`, the same seeded dataset and the same scripted request sequence. Nothing
was run against Supabase, Railway or Vercel.

## Step zero: baseline re-validated

The source still matched the Phase 1 findings. Re-running the Phase 1 probes on the
unchanged code reproduced its numbers: dashboard cold 1,081 ms, `/auth/me` 213 ms, refresh
527 to 744 ms with 5 statements, five parallel page requests 673 ms. A preflight response
carried no `Access-Control-Max-Age`.

---

## INF-001 Deployment region (P0): assessment only

| Item | Finding |
|---|---|
| Repository evidence | `railway.json` sets the Dockerfile builder, healthcheck `/api/v1/health/readyz` and one replica; **no region**. Nothing in `apps/web` sets a Vercel region. Supabase pooler host is `aws-0-ap-southeast-1` (Singapore). |
| Health endpoints | `/api/v1/health/healthz` (no database) and `/api/v1/health/readyz` (one `SELECT 1` plus a Redis ping). |
| Measured | Not possible without contacting production, which this phase does not do. |
| Change | None. |

The browser calls the API directly (client-side fetches), so the latencies that matter are
browser→Railway on every request and Railway→Supabase on every SQL statement.
Browser→Vercel only affects page shells and static assets; there is no Vercel→Railway hop.
**Needed from you (read-only):** the Railway service region, the Vercel project region, and
from a device in Odisha:

```bash
curl -s -o /dev/null -w "connect %{time_connect}s  total %{time_total}s\n" https://api.bobsmomo.com/api/v1/health/healthz
```

```bash
curl -s -o /dev/null -w "connect %{time_connect}s  total %{time_total}s\n" https://api.bobsmomo.com/api/v1/health/readyz
```

`readyz` minus `healthz` approximates one Railway→Supabase round trip. A page makes 1 to 3
browser round trips but 2 to 11 database round trips, so the API should sit next to the
database (Singapore) unless the browser→Singapore time turns out to be much larger than
browser→current region; the measurement decides.

---

## FE-001 CORS preflight caching (P0): done

| | |
|---|---|
| Root cause | `enableCors` had no `maxAge`; Chromium then caches a preflight for 5 s, so authenticated calls (Authorization, JSON, Idempotency-Key are not "simple") preflight again and again. |
| Change | `maxAge: 7200` in `corsOptions()` (Chromium's cap; Firefox honours up to 86,400). Origin allow-list, credentials, methods and reflected headers unchanged. |
| Files | `apps/api/src/config/env.ts`, `apps/api/test/cors.test.ts` |
| Tests | `cors.test.ts` 6 passed (asserts `access-control-max-age: 7200`, allowed origins, refused look-alike origins). |
| Before / after | `curl` preflight: no `Access-Control-Max-Age` / `Access-Control-Max-Age: 7200`. Unknown origin: still no `Access-Control-Allow-Origin` (browser still blocks it). |
| Browser check | Chromium, isolated stack: first request to each URL preflighted once; reloading and returning to already-visited URLs sent **no** preflight. |
| Limitation | Browsers cache preflights per URL (including query string), so the first request to each new URL still preflights. |

---

## OBS-001 Observability (P0): done

| Part | Change | Files |
|---|---|---|
| API per-route timing | Every request recorded by its **route pattern** (`GET /api/v1/employees/:id`, never an id or query string) into a per-minute window: count, p50, p95, max, 5xx count. Bounded to 200 keys and 1,000 samples per key. | `apps/api/src/common/metrics/timing-window.ts`, `apps/api/src/common/middleware/request-id.middleware.ts` |
| Web Vitals | `useReportWebVitals` (built into Next 15) sends INP, LCP and CLS with rating, page path and navigation type, by `fetch(keepalive)`, `credentials: 'omit'`, errors swallowed. The API normalises ids out of the path and aggregates like the API timings. Nothing personal is sent or stored. | `apps/web/components/web-vitals-reporter.tsx`, `apps/web/app/layout.tsx`, `apps/api/src/common/metrics/metrics.controller.ts`, `apps/api/src/app.module.ts` |
| Database | Existing per-minute Prisma summary now also counts transactions and rollbacks (from the BEGIN/ROLLBACK statement events, no extra instrumentation). | `apps/api/src/common/prisma/prisma.service.ts` |
| Not done | Connection-pool utilisation and per-transaction duration need Prisma's `metrics` preview feature (a schema generator change); left out to avoid schema changes. |
| Tests | `metrics.test.ts` 8 passed (percentiles, key cap, route normalisation, endpoint validation refusing unknown metrics, extra fields, negative values; `jobsEnabled`). Browser check: summaries for `http-metrics`, `web-vitals` and the database appeared in the API log. |
| Security | The vitals endpoint is public (vitals can fire before sign-in) but accepts only a strict five-field payload, max 120-character path; memory bounded. |

---

## FE-002 and API-001 Authentication boot and refresh (P1): done

| | |
|---|---|
| Root cause | A reload ran refresh (5 sequential statements: SELECT, BEGIN, UPDATE, INSERT, COMMIT), then `/auth/me`, then page data. |
| Change: API | Rotation is one SQL statement: `WITH revoked AS (UPDATE … WHERE id = $1 AND "revokedAt" IS NULL RETURNING …) INSERT … SELECT … FROM revoked`. A single statement is atomic in PostgreSQL. It runs in parallel with the profile read. The refresh response now also carries `user`: exactly the `/auth/me` profile. |
| Change: web | `refreshOnce` passes `user` to a profile handler; the auth provider uses it and skips `/auth/me` on boot (falls back to `/auth/me` if an older API omits it). Every later token refresh also updates the session's permissions, so the navigation follows access changes without a reload. `/auth/me` is unchanged for other callers. |
| Files | `apps/api/src/modules/auth/auth.service.ts`, `apps/api/src/modules/auth/auth.repository.ts` (`rotateRefreshToken`; unused `revokeToken` removed), `apps/web/lib/api.ts`, `apps/web/lib/auth.tsx`, `apps/api/test/auth-refresh.e2e.test.ts` |
| Security kept | Rotation, reuse detection (family revoked on a replayed token), expiry, http-only cookie, `x-refresh-request` CSRF header, disabled-account refusal, access-version check (tokens still carry `av`), 5 s replay window for parallel tabs. Profile contains no secrets (test asserts no hash). |
| Security improved | The old update was unconditional, so two simultaneous refreshes could both rotate. The new statement only revokes a still-live token: exactly one caller rotates; the other shares its answer through the replay cache (polls up to 0.5 s) or gets a 401 without revoking the family. |
| Tests | `auth-refresh.e2e.test.ts` 5 passed (profile equals `/auth/me`, no secrets; rotation dates written in UTC; 5 simultaneous refreshes → one successor, all 200, same token; reuse after the replay window → 401 `AUTH_TOKEN_REUSED` and family revoked; disabled account → 403). `auth.e2e.test.ts` 11 passed. |
| Before / after | Refresh 744 / 527 ms, 5 statements → **425 / 217 ms, 2 statements**. Boot chain refresh + `/auth/me`: ~740 to 957 ms → **217 to 425 ms** (one request). Browser check: four reloads, no `/auth/me` request. |

---

## DB-001 Interactive transactions (P1): done selectively

All 39 interactive transactions were scanned (statement count, helper calls, loops, external
calls; script in the session scratchpad).

| Class | Transactions | Decision |
|---|---|---|
| A. Fixed and small (2 to 9 statements, no loops, no network calls) | 31 (sales entry create/amend, leave, salary, employees, attendance punch/breaks/verify, tasks create/update/cancel, purchase requests, CRM, game, messaging, password reset) | Keep Prisma defaults. ≤ ~1 s even at 100 ms round trips. |
| Already configured | 4 (login, refresh no longer a transaction, change password, employee create, user management) | Unchanged. |
| B/D. Size grows with the request | 5: purchase record (`purchase.service.ts` create, ≤60 lines × ~7 statements), purchase void, checklist submit (`tasks.service.ts`), template update (`templates.service.ts`), bulk shifts (`shifts.service.ts`) | **Sized options** via `sizedTxOptions(expected statements)`: 10 s connection wait, timeout = 5 s + 300 ms per expected statement, capped at 60 s. |
| E. Needs architectural correction | Same 5 | Per-line work (item lookup, stock lock, ledger insert, balance update) should be batched so the transaction is short; tracked for Phase 3. |

Reproduction, ≈100 ms round trip, before → after:

| Operation | Before | After |
|---|---|---|
| Record purchase, 6 lines | **Failed** at 5,761 ms: "Transaction already closed … timeout 5000 ms" | Saved, 5,664 ms |
| Record purchase, 12 lines | **Failed** at 5,474 ms: "Transaction not found" | Saved, 8,939 ms |
| Void purchase, 6 / 12 lines | Not reachable (create failed) | 4,016 / 7,252 ms |

Files: `apps/api/src/common/prisma/transaction-options.ts`, the five services above. Tests:
full suite (below); purchase, tasks and workforce suites pass.

---

## API-002 Dashboard serve-stale-while-rebuilding (P1): done

| | |
|---|---|
| Root cause | After 60 s the entry expired and the next visitor waited for a full rebuild (~1 s at 100 ms round trips). |
| Change | Entry stores `{builtAt, payload}` for 5 minutes. Under 60 s old: served. 60 s to 5 min: served immediately while **one** background rebuild per key replaces it. Over 5 min or absent: built while the request waits, as before. A failed background rebuild is logged and the last good copy stays until it expires. Key prefix changed to `dash2` (stored shape changed); key parts unchanged (variant derived from permissions, sorted outlet set hash, business date). |
| Freshness guarantee | A dashboard is never more than 5 minutes old, normally under 60 s. |
| Files | `apps/api/src/modules/analytics/analytics.service.ts`, `apps/api/test/dashboard-cache.e2e.test.ts`, `apps/api/test/db-connections.e2e.test.ts` (key name) |
| Tests | `dashboard-cache.e2e.test.ts` 5 passed (first build stored; stale copy returned to 5 parallel callers in < 500 ms with exactly one rebuild; too-old copy rebuilt first; failed rebuild keeps serving the last good copy; outlet sets never share an entry). `analytics.e2e.test.ts` 36 passed. |
| Before / after | First-ever build unchanged (1,053 to 1,081 ms). Request 62 s after the build: **342 ms** (stale copy, of which ~300 ms is the sign-in check's own expired 60 s permission cache), then 7 ms once rebuilt. The Phase 1 code rebuilt synchronously at this point (not separately measured; a build takes 1,053 to 1,081 ms). |

---

## DEV-002 Local scheduled jobs (P1): done

| | |
|---|---|
| Root cause | Jobs ran unless `JOBS_ENABLED=false`; the local `.env` does not set it, so a developer's API ran the crons against the shared Supabase database. |
| Change | Unset `JOBS_ENABLED` now means on only when `NODE_ENV` is `production` or `staging`. The Railway image sets `NODE_ENV=production`, so production is unchanged. An explicit `true`/`false` always wins. Advisory locks unchanged. The API logs `scheduled jobs: on/off` at boot. `.env.example` documents it and recommends a separate development database. |
| Files | `apps/api/src/common/jobs/jobs-enabled.ts`, `apps/api/src/main.ts`, `.env.example` |
| Tests | `metrics.test.ts` (`jobsEnabled`: production/staging on, development/unset off, explicit value wins). |
| Not changed | `apps/api/.env` (contains credentials; not edited). Pointing local development at its own database is your decision. |

---

## API-003 List counts (P2): assessed, not changed

The total is used for pagination on 11 pages and read in 28 places (`meta.total`). The count
runs in parallel with the list query, so it adds no latency to a single request; its cost is
a second connection under concurrency (five parallel page requests: 560 to 673 ms). Removing
or estimating it would change response contracts for little measured gain. No change.

## DEV-001 Turbopack (P2): evaluated, not adopted

Same routes, first visit, `next dev`:

| | webpack (current) | Turbopack |
|---|---|---|
| `/login` | 5.0 s | 7.3 s |
| Module pages | 0.46 to 0.63 s | 0.79 to 0.98 s |
| Second visit `/dashboard` | 0.13 s | 0.45 s |

Pages and CSS worked under Turbopack, but it was slower on this machine. `dev` script unchanged.

---

## Regression run

| Suite | Result |
|---|---|
| API full suite | 473 passed, 11 skipped (suites that run alone), **9 failed**: all in `notifications.e2e`. The WSL test database clock was 130 s behind Windows; with the test's time margin widened in a throw-away copy, 14 of 15 pass and the remaining one (low-stock digest) failed before this work. Pre-existing, environmental. |
| `db-connections.e2e` (`DB_POOL_SIZE=3`) | 4 passed; peak connections still 4 (pool + lock client) |
| `login-rate-limit.e2e` (`LOGIN_IP_FAILURE_LIMIT=5`) | 3 passed |
| Shared / web unit tests | 18 / 25 passed |
| API typecheck, lint, build | Passed |
| Web typecheck, production build | Passed; route sizes unchanged (103 kB shared, `/dashboard` 182 kB) |
| Repository lint | 2 errors, both pre-existing in `apps/web/features/inventory/receive-stock-flow.tsx` |
