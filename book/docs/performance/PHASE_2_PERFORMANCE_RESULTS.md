# Phase 2 performance results

Bob's Momo CRM, 29 November 2026. Per-finding detail: [implementation log](PHASE_2_IMPLEMENTATION_LOG.md).
Findings: [Phase 1 audit](PHASE_1_PERFORMANCE_AUDIT.md) (unchanged).

All figures come from the isolated test database with ≈100 ms injected database round trip
and a pool of 3, measured the same way before and after. **No production measurement was
taken.** Production numbers will differ, mostly in proportion to the real round-trip times
(see INF-001).

## Executive summary

- A page reload makes **one** sign-in request instead of two, and that request makes 2
  database round trips instead of 5: boot sign-in went from ~740 to 957 ms to **217 to 425 ms**.
- Browsers now reuse each CORS preflight for 2 hours instead of 5 seconds, removing one
  network round trip from most authenticated requests after the first.
- The dashboard no longer makes anyone wait for a rebuild when its 60 s cache ages: the
  previous copy (≤ 5 min old) is served while one rebuild runs behind it.
- Recording or voiding a purchase with 6 or more lines **failed** at 100 ms database latency;
  it now completes. This was a correctness fix as much as a speed one.
- Per-route API p50/p95, browser INP/LCP/CLS and transaction counts are now in the API log
  every minute, so production can be measured instead of estimated.
- A developer's local API no longer runs scheduled jobs against the shared database by default.

## Before and after

| Measure | Before | After |
|---|---|---|
| Refresh token (cold / warm connection) | 744 / 527 ms, 5 statements | 425 / 217 ms, 2 statements |
| Reload sign-in chain | refresh + `/auth/me` (+213 ms) | refresh only |
| CORS preflight | cached 5 s (no `Max-Age`) | `Access-Control-Max-Age: 7200` |
| Dashboard, first build | 1,081 ms | 1,053 to 1,074 ms (unchanged by design) |
| Dashboard, 62 s after build | rebuilt while waiting (build ≈ 1.05 s) | 342 ms (stale copy), then 7 ms |
| Purchase, 6 lines: create / void | **failed** (transaction timeout) | 5,664 / 4,016 ms |
| Purchase, 12 lines: create / void | **failed** | 8,939 / 7,252 ms |
| 5 parallel page requests | 673 ms | 560 ms |
| List endpoints | 108 to 324 ms | unchanged |
| Web bundle (shared / `/dashboard`) | 103 / 182 kB | 103 / 182 kB |

## Files changed

API: `config/env.ts`, `common/metrics/timing-window.ts` (new),
`common/metrics/metrics.controller.ts` (new), `common/middleware/request-id.middleware.ts`,
`common/prisma/prisma.service.ts`, `common/prisma/transaction-options.ts` (new),
`common/jobs/jobs-enabled.ts`, `main.ts`, `app.module.ts`, `modules/auth/auth.service.ts`,
`modules/auth/auth.repository.ts`, `modules/analytics/analytics.service.ts`,
`modules/purchase/purchase.service.ts`, `modules/tasks/tasks.service.ts`,
`modules/tasks/templates.service.ts`, `modules/workforce/shifts.service.ts`.
Web: `lib/api.ts`, `lib/auth.tsx`, `components/web-vitals-reporter.tsx` (new), `app/layout.tsx`.
Other: `.env.example`. Tests: `cors.test.ts`, `db-connections.e2e.test.ts`, and new
`metrics.test.ts`, `auth-refresh.e2e.test.ts`, `dashboard-cache.e2e.test.ts`.

No schema change, no migration, no new dependency, no pool or global timeout change.

## Test results

| Suite | Result |
|---|---|
| API full suite | 473 passed, 11 skipped, 9 failed (all `notifications.e2e`, caused by the test machine's 130 s clock skew; 1 of them, the low-stock digest, also failed before Phase 2) |
| New tests (metrics, refresh, dashboard cache) | 8 + 5 + 5 passed |
| CORS / auth / analytics | 6 / 11 / 36 passed |
| DB connections (pool 3) / login rate limit | 4 passed, peak 4 connections / 3 passed |
| Shared / web unit tests | 18 / 25 passed |
| Typecheck, lint, builds | Passed (2 pre-existing lint errors in `receive-stock-flow.tsx`) |
| Browser (isolated stack) | No `/auth/me` on 4 reloads; no repeat preflights; telemetry lines present |

## Remaining bottlenecks

1. **Region placement (INF-001)**: likely the largest remaining factor; unmeasured. Needs
   your Railway and Vercel regions and the two `curl` timings in the implementation log.
2. **Per-line purchase work**: 6 to 12 lines still take 4 to 9 s at 100 ms round trips
   because each line runs ~7 sequential statements. Batching is the fix.
3. **Sign-in permission cache**: the access context reloads every 60 s per user (~300 ms at
   100 ms round trips); visible on the stale dashboard request above.
4. **List counts (API-003)**: left as is; revisit only if production p95 shows it.

## Production verification after deploy

1. Deploy the **API before or together with** the web app. A new web app against an old API
   still works (it falls back to `/auth/me`); an old web app against the new API ignores the
   extra `user` field.
2. In the Railway logs, confirm within a few minutes:
   - `scheduled jobs: on (NODE_ENV=production)` at boot;
   - `http-metrics last 60s` lines with per-route p50/p95;
   - `web-vitals last 60s` lines once people use the app;
   - the `db last 60s` line now including transactions and rollbacks.
3. In browser developer tools on a reload: one `/auth/refresh`, no `/auth/me`; a preflight
   response carrying `Access-Control-Max-Age: 7200`.
4. Record a purchase with 6+ lines; it should save.
5. Compare `http-metrics` p95 for `POST /api/v1/auth/refresh` and `GET /api/v1/analytics/dashboard`
   over a day with the Phase 1 expectations.

## Rollback

Every change is a code change; there is nothing to undo in the database or infrastructure.
Revert the commit (or redeploy the previous Railway and Vercel builds). Specific switches:

- Jobs: set `JOBS_ENABLED=true` anywhere the old always-on default is wanted.
- Dashboard: old `analytics:dash:` keys are no longer read; new `analytics:dash2:` keys
  expire on their own within 5 minutes after a rollback.
- Refresh tokens issued by either version are valid under both (same table, same hashing).

## Phase 3 recommendations (not started; awaiting approval)

1. Decide region placement from the INF-001 measurements.
2. Batch per-line purchase, checklist, template and shift work so those transactions are
   short and size-independent.
3. Extend the sign-in permission cache lifetime with version-based invalidation (the access
   version already exists on tokens).
4. Use a week of production `http-metrics` and `web-vitals` data to choose the next targets.
