# Phase 1 performance audit

Bob's Momo CRM. Audit only: no source, schema, configuration or data was changed.
Written 29 November 2026.

**How evidence was gathered.** Code was read in the repository. Runtime numbers come from
the built API (`apps/api/dist`) running against an **isolated local PostgreSQL 16** test
database with **50 ms of network delay added each way (about 100 ms round trip)**, which
matches the ~100 ms per round trip measured to the Supabase pooler on 25 October 2026.
Every SQL statement was logged (statement text only, no parameters). Frontend numbers come
from a production build and a `next dev` run of a copy of `apps/web` in a scratch folder.
**Nothing was run against Supabase, Railway or Vercel**, so production numbers marked
"needs runtime verification" are genuinely unknown.

---

## A. Executive summary

The application is not slow because of heavy JavaScript or expensive queries. Bundles are
modest (103 kB shared, at most 182 kB per route) and every measured query is cheap. It is
slow because **almost every interaction waits on several network round trips in series**,
and each one is long:

1. **Browser to API.** Every authenticated API call is preceded by a CORS preflight that the
   browser re-sends every 5 seconds (no `Access-Control-Max-Age`), so most clicks pay two
   browser-to-API round trips instead of one (FE-001).
2. **API to database.** Each SQL statement costs one round trip to Supabase (two the first
   time a connection runs it). A typical list screen is 2 statements, about 110 to 220 ms; a
   cold dashboard is 11 statements, about 1.05 s; a session refresh is 5 statements in a row,
   0.53 to 0.75 s (measured, section L).
3. **Where the servers are.** The region of the Railway API relative to the Supabase project
   (Singapore) and to users in India is not visible from the repository (INF-001). If the API
   is far from the database, every statement in point 2 gets slower by the same factor; this
   is the single biggest unknown.
4. **Page reloads** wait for refresh, then `/auth/me`, then the page's own data, about 1 s of
   skeleton before content even at 100 ms round trips (FE-002).
5. **Local development feels slower than production** for three extra reasons: `next dev`
   compiles each module on its first visit (0.5 to 5 s), the local API runs the scheduled jobs
   against the shared Supabase database, and it shares the 15-connection pooler with Railway
   (DEV-001, DEV-002).

Application-wide problems: FE-001, FE-002, INF-001, DB-001, OBS-001. Module-specific: the
dashboard (API-002), the outlet switcher (FE-004).

**Evidence gaps:** production regions (Railway, Vercel), real browser-to-API latency, Railway
Redis presence, live query plans, real-user INP/LCP. Section L lists how to capture them.

---

## B. Architecture (verified)

| Layer | Verified |
|---|---|
| Monorepo | Bun 1.3 workspaces: `apps/api` (NestJS 11), `apps/web` (Next.js 15.5), `packages/shared` (zod schemas, permission catalogue) |
| Frontend rendering | App Router, but **66 of 67 pages are client components** (`'use client'`); data is fetched in the browser after the page mounts. No `loading.tsx` files. |
| Data fetching | TanStack React Query. Defaults (`apps/web/lib/query.ts`): `staleTime` 5 min, `gcTime` 30 min, no refetch on focus, no retry on 4xx. |
| API calls | Browser calls the API directly on another origin (`NEXT_PUBLIC_API_URL`), bearer token in memory, refresh cookie, `Idempotency-Key` on writes (`apps/web/lib/api.ts`). |
| Auth on each request | `JwtAuthGuard` verifies the token, then `AccessService.context()` (cached per user and access version: Redis or in-process), then `PermissionsGuard`, `OutletGuard` (active outlets cached). |
| ORM | Prisma 6.19, one `PrismaService` per process, explicit pool (`DB_POOL_SIZE`: 3 locally, 5 in production, 20 s pool wait), `relationJoins` enabled, one extra 1-connection client for job locks. |
| Database | Supabase Postgres via the Session Pooler (15 clients per project), shared by local development and Railway. |
| Caching | Redis if `REDIS_URL` is set, else per-process memory. Local `.env` has no `REDIS_URL`. Cached: dashboard (60 s), access context (60 s, version-checked), active outlets, idempotency replies, refresh-token rotation. |
| Jobs | `@nestjs/schedule` crons inside the API process, guarded by Postgres advisory locks; outbox dispatcher every 30 s. |
| Deployment | Web on Vercel, API on Railway (Dockerfile, `numReplicas: 1`). Regions not in the repository. |

---

## C. Frontend findings

### C.1 Interaction responsiveness
No expensive synchronous handlers were found: clicks set state and start a fetch or mutation;
buttons already show a pending state (`Button pending`). The felt delay is the network wait
after the click, not main-thread work. **Not verified with a browser profiler** (needs a
Performance-panel recording, section L).

### C.2 Rendering
Global providers (`QueryProvider`, `AuthProvider`, `ToastProvider`) keep stable values
(`AuthProvider` memoises its context value; `useCan` is a memoised callback; the shell
memoises the filtered navigation). No evidence of whole-app re-renders on unrelated state.
`reactStrictMode` double-runs effects in development only. Memoisation changes are **not**
recommended without a profiler trace showing a problem.

### C.3 Navigation
Each module is a client page that fetches its data only after it mounts, with no
route-level loading UI, so a first visit always shows a skeleton for at least one API round
trip (two with the preflight). Returning to a page within 5 minutes is instant (React Query
cache).

### C.4 Data fetching
- Request deduplication and stale reuse are already handled by React Query.
- Polling: notification bell 60 s on every page; attendance board 30 s; message thread 15 s;
  messages and notifications lists 60 s. Reasonable.
- The outlet switcher writes the chosen outlet to `localStorage`, but **nothing reads it**
  (`selectedOutletId()` has no callers), so switching outlets changes nothing (FE-004).

### C.5 Heavy components
Charts are hand-written SVG (no chart library). Tables are small at current data volumes;
no virtualisation is needed yet.

### C.6 Bundles (measured, production build)
| Measure | Size |
|---|---|
| JavaScript shared by all routes | 103 kB |
| Smallest / largest route first load | 103 kB / 182 kB (`/dashboard`) |
| Typical module page | 123 to 160 kB |
Font Awesome is imported per icon and shared between `/admin` and `/dashboard`. Poppins
loads five weights (400 to 800). Not a primary cause.

### C.7 Local development (measured)
| Route, first visit in `next dev` (webpack) | Compile time |
|---|---|
| `/login` | 5.0 s |
| `/dashboard` | 2.4 s |
| `/inventory/stock`, `/employees`, `/attendance`, `/tasks`, `/purchases/requests`, `/reports/sales`, `/admin` | 0.46 to 0.63 s each |
| Any route on the second visit | ~0.13 s |

---

## D. Shared components and global architecture

| Rank | Component | Modules affected | Finding |
|---|---|---|---|
| 1 | `apps/web/lib/api.ts` with `apps/api/src/main.ts` CORS | All | Preflight before every authenticated call (FE-001) |
| 2 | `AuthProvider` boot + `(app)/layout.tsx` gate | All, on every reload | Three sequential requests before content (FE-002) |
| 3 | `JwtAuthGuard` + `AccessService` | All API calls | 0 statements when cached; 1 statement on a miss. Fine. |
| 4 | `OutletSwitcher` | All | Does nothing (FE-004) |
| 5 | `NotificationBell` | All | 1 small request per minute per tab. Fine. |

---

## E. Backend findings

### E.1 Request lifecycle
Per request: request-id middleware, JWT verify (CPU only), access context (cache), permission
and outlet checks (cache), the handler. No request-scoped providers. No measurable overhead
beyond the database statements.

### E.2 Measured endpoints (≈100 ms round trip, 3-connection pool)
| Endpoint | Cold | Warm | Statements |
|---|---|---|---|
| `GET /auth/me` | 209 ms | 212 ms | 1 |
| `GET /notifications/unread-count` | 214 ms | 225 ms | 1 |
| `GET /outlets` | 213 ms | 209 ms | 1 |
| `GET /analytics/dashboard` | **1,051 ms** | 4 ms (cached 60 s) | 11 |
| `GET /inventory/stock` | 220 ms | 112 to 140 ms | 2 |
| `GET /inventory/items` | 207 ms | 109 ms | 2 |
| `GET /employees` | 216 ms | 110 ms | 2 |
| `GET /attendance/today` | 213 ms | 113 ms | 1 |
| `GET /tasks` | 213 ms | 214 to 321 ms | 2 to 4 |
| `GET /purchase-requests`, `/purchases`, `/sales-entries`, `/vendors`, `/admin/users` | 207 to 216 ms | 207 to 214 ms | 2 |
| `GET /analytics/sales` (30 days) | 211 ms | 211 ms | 1 |
| `GET /analytics/consumption` (30 days) | 426 ms | 322 ms | 3 |
| `POST /auth/login` | 1,573 ms | | 8 (incl. argon2) |
| `POST /auth/refresh` | 748 ms | 527 ms | 5, all sequential |
| 5 page-load requests in parallel | 539 ms wall (pool 3) | | |
| same, pool 10 | 801 ms wall | | new connections cost more |

Each statement took ~205 ms (two round trips) the first time a connection ran it and ~102 ms
(one round trip) afterwards, consistent with Prisma preparing statements per connection.

### E.3 Concurrency
18 service files run `findMany` and `count` in parallel for list endpoints: two connections
per list request. With a 3-connection pool and 4 to 5 requests per page load, requests queue
(539 ms wall versus 210 ms for one request). A larger pool did not help (801 ms) because
opening connections is itself several round trips.

---

## F. Database findings

- **Prisma client lifecycle:** one main client plus one 1-connection lock client, sized pools,
  per-minute query stats in the log. No duplicate clients in application code (test files and
  scripts create their own, as expected).
- **Historical issues:** the Session Pooler exhaustion is mitigated by explicit pool sizes
  (verified in code, `prisma.service.ts`, `database-url.ts`); the "Transaction not found"
  error is fixed for user management (`ADMIN_TX_OPTIONS`). **36 other interactive
  transactions still use Prisma's default 5 s timeout** (list in DB-001) and can fail the same
  way when the database round trip spikes.
- **Queries:** no N+1 patterns found in the measured paths; every measured statement is a
  single indexed lookup at current volumes. The dashboard runs 11 statements, at most 3 at a
  time.
- **Indexes:** the busy tables already have indexes matching their filters (for example
  `Task(outletId,status,dueAt)`, `AttendanceDay(outletId,businessDate)`,
  `StockTransaction(outletId,businessDate)`, `Notification(userId,readAt,createdAt)`). With
  tables of a few hundred rows, no new index can be justified without live query plans
  (needs runtime verification once data grows).
- **Connection management:** local development and Railway share one Supabase project and
  its 15-client pool. Local defaults: 3 + 1 connections, and the scheduled jobs run locally
  because `JOBS_ENABLED` is not set.

---

## G. Redis and caching assessment

The data volumes are small; the cost is round trips, not computation. Caching helps only
where it removes round trips from a hot path.

| Data | Today | Recommendation |
|---|---|---|
| Dashboard aggregates | Cached 60 s per variant and outlet set | **Good candidate** for serve-stale-while-refreshing, so the 1 s cold build is never on the click path. Invalidation: time only, as today. |
| Access context (permissions) | Cached 60 s, invalidated by version | Keep. Already correct. |
| Active outlets | Cached | Keep. |
| Reference data (units, categories, departments) | Client cache 5 min | No server cache needed. |
| Employee lists, stock levels, tasks | Uncached | **Conditional.** Not worth it now; each is 1 to 2 statements. |
| Attendance punches, stock movements, sales entries, purchases, access changes | Uncached | **Never serve stale.** |

Redis is useful in production only for sharing these caches across replicas and for
idempotency; with one replica, in-memory works. **Whether Railway has `REDIS_URL` set needs
verification**: if not, the 60 s caches reset on every deploy, which is acceptable.

---

## H. Background processing

| Operation | Where it runs | Assessment |
|---|---|---|
| Notifications | Outbox table + 30 s dispatcher | Already asynchronous. |
| Low-stock digest, overdue and recurring tasks | Scheduled jobs | Already off the request path; should not run from local development against the shared DB (DEV-002). |
| Report CSV export | In the request | Bounded by the report span limit; fine at current size. |
| Dashboard build | In the request on a cache miss | Move the rebuild off the click path (API-002). |
| Session refresh writes | In the request (must be) | Keep synchronous; reduce statements (API-001). |

---

## I. Observability gaps

| Can we measure? | Today |
|---|---|
| API request duration | Yes, per request in logs, slow ones as warnings |
| Query duration, query count | Yes, slow-query log and a per-minute summary |
| Transaction duration | Only via statement logs |
| Connection pool usage | No (only peak tests) |
| Real-user INP, LCP, CLS, long tasks | **No** |
| Browser-to-API latency in production | **No** |
| Error rate, request volume | Railway logs only |

Lightweight plan: report Web Vitals from the browser (Next.js `useReportWebVitals`, posted to a
log endpoint or Vercel Speed Insights), and print request p50/p95 per route in the existing
per-minute API summary. No monitoring stack needed.

---

## J. Prioritised issue register

| ID | P | Layer | Affected | File / identifier | Evidence | Root cause | User impact | Recommended fix | Risk | Verification |
|---|---|---|---|---|---|---|---|---|---|---|
| INF-001 | P0 | Infrastructure | All | Railway service region (not in repo) | Supabase is in Singapore; Railway and Vercel regions unknown | Each statement pays API-to-DB distance; each click pays browser-to-API distance | Every interaction | Confirm regions; host the API in the same region as Supabase (Singapore) | Medium (redeploy) | Needs runtime verification: `curl -w` timing to `/api/v1/health/healthz` and `/readyz` from India |
| FE-001 | P0 | Frontend/API | All | `apps/api/src/main.ts` `enableCors(corsOptions())`; `apps/api/src/config/env.ts` `corsOptions()`; `apps/web/lib/api.ts` `buildInit` | No `maxAge`; requests send `Authorization`, JSON body and `Idempotency-Key`; `OPTIONS` requests visible in earlier browser network logs | Browser preflight cached only 5 s by default | Most clicks pay 2 round trips to the API | Add `maxAge: 7200` to the CORS options | Low | Network panel: `OPTIONS` disappears after the first call per URL for 2 h |
| FE-002 | P1 | Frontend/API | Every reload | `apps/web/lib/auth.tsx` boot effect; `apps/web/app/(app)/layout.tsx`; `apps/api/src/modules/auth/auth.service.ts` `refresh` | Refresh 527 to 748 ms (5 statements), then `/auth/me` 210 ms, then page data | Sequential boot chain, whole app gated on it | ~1 s of skeleton per reload | Return the profile in the refresh response (drop `/auth/me` from boot); start page queries as soon as the token arrives | Low | Reload to first content time, before and after |
| API-001 | P2 | API/DB | Every reload | `auth.service.ts` `refresh` | `SELECT` token, `BEGIN`, `UPDATE`, `INSERT`, `COMMIT` sequential | Rotation as an interactive transaction | +0.5 s per reload | Rotate with fewer round trips (single statement or batched transaction) | Medium (security path) | Statement count 5 to ≤2; refresh tests |
| DB-001 | P1 | DB | Sales, purchase, tasks, attendance, leave, salary, shifts, CRM, messaging, employees, password reset | 36 `$transaction(async ...)` calls without options (e.g. `sales.service.ts:121`, `attendance.service.ts:254`, `purchase.service.ts:162`, `tasks.service.ts:733`) | Same pattern caused "Transaction not found" in user creation | Prisma default 5 s timeout, 2 s wait | Rare failed saves under latency spikes | One shared transaction-options constant applied everywhere | Low | Existing e2e suites; latency-injection test |
| DEV-001 | P1 | Frontend (dev) | Local only | `apps/web/package.json` `dev` | 0.5 to 5 s compile on first visit per route | Webpack dev compiler | First click on each module | Try `next dev --turbopack`; keep webpack for `next build` | Low | Same compile-time table |
| DEV-002 | P1 | Infrastructure (dev) | Local + production | `apps/api/.env` (no `JOBS_ENABLED`, no `DB_POOL_SIZE`) | Jobs default on; both environments share the 15-client pooler | Local crons and local queries compete with production | Slower local and production under load | Set `JOBS_ENABLED=false` locally; prefer a separate dev database | Low | Per-minute query summary |
| API-002 | P2 | API | Dashboard | `apps/api/src/modules/analytics/analytics.service.ts` `dashboard` | Cold 1,051 ms, cached 4 ms | Rebuild on the request after the 60 s cache expires | Dashboard opens slowly once a minute | Serve the cached copy and rebuild in the background | Low | Cold-open timing |
| FE-003 | P2 | Frontend | All modules | Client pages, no `loading.tsx` | First visit = mount then fetch | Fetch starts only after navigation completes | Skeleton on every first visit | Prefetch the main list queries on navigation-link hover or focus | Low | Click-to-content time |
| API-003 | P2 | API/DB | List screens | 18 files with `Promise.all([findMany, count])` | 2 connections per list; 539 ms wall for 5 parallel page requests | Count on every page request | Queueing on page loads | Skip the count when the client does not need it, or count once per filter | Medium | Parallel page-load timing |
| FE-004 | P2 | Frontend | All | `apps/web/components/shell/outlet-switcher.tsx` `selectedOutletId` | No callers | Selection never reaches queries | Switching outlets appears to do nothing | Put the selected outlet in the query keys and API params | Medium (functional) | Outlet switch scenario |
| DB-002 | P3 | DB | All | Prisma statement cache | 205 ms first run per connection vs 102 ms | Prepare + execute on a new connection | First request after idle | Keep pools small and warm; do not raise pool size for speed | Low | Cold vs warm timings |
| FE-005 | P3 | Frontend | All | `apps/web/app/layout.tsx` Poppins | 5 weights | Font payload | First load only | Load the weights actually used | Low | LCP |
| OBS-001 | P1 | Observability | All | n/a | No INP/LCP, no production latency figures | Not instrumented | Problems cannot be confirmed | Web Vitals reporting; per-route p95 in the API summary | Low | Data appears in logs |

---

## K. Implementation roadmap

The evidence changes the suggested order: infrastructure and protocol fixes come first because
they speed up every screen at once.

| Phase | Content |
|---|---|
| 2 | INF-001 (confirm regions and co-locate), FE-001 (CORS max age), OBS-001 (measure before and after) |
| 3 | FE-002 + API-001 (boot chain), DB-001 (transaction options), API-002 (dashboard serve-stale) |
| 4 | DEV-001, DEV-002 (local development), API-003 (counts), DB-002 (pool warmth) |
| 5 | FE-003 (prefetch), FE-004 (outlet switcher), Redis only if a second API replica is added |
| 6 | Re-run section L; regression suites |

---

## L. Baseline and verification plan

**Already measured** (isolated database, ~100 ms round trip): tables C.6, C.7 and E.2.

**Must be captured before Phase 2:**
1. Railway, Vercel and Supabase regions.
2. From a phone or laptop in Odisha: `curl -w "%{time_connect} %{time_starttransfer}"` against
   the production `/api/v1/health/healthz` (no database) and `/health/readyz` (one `SELECT 1`).
3. A Chrome Performance recording and a Network export of: sign-in, dashboard open, opening
   Inventory, applying a filter, submitting a stock receipt.
4. Web Vitals (INP, LCP, CLS) from real users for one week.

**Test scenarios:** initial load; sign-in; dashboard open (cold and cached); sidebar navigation
across Inventory, Purchases, Employees, Attendance, Tasks, Sales, Reports; opening and closing
a dialog; opening a select; employee search; a table filter; pagination; a form submission
(stock receipt, purchase record, sales entry); an attendance punch; opening each report;
switching outlets; changing a user's access and checking it applies on their next request.

**Targets:** click-to-content ≤ 300 ms for cached screens and ≤ 600 ms for uncached list
screens; reload-to-content ≤ 1 s; INP ≤ 200 ms (p75); no request waits on a CORS preflight
after the first per route.

**Regression checks:** API e2e suites, web unit tests, production build, the access-control
and user-creation suites.

---

## M. Top 10 actions, in order

1. Confirm the Railway, Vercel and Supabase regions; move the API next to the database if they differ (INF-001).
2. Add `maxAge: 7200` to the API CORS options (FE-001).
3. Add Web Vitals and per-route p95 timing so every later change is measured (OBS-001).
4. Return the user profile with the token refresh and start page queries immediately (FE-002).
5. Apply one transaction-options constant to the 36 remaining interactive transactions (DB-001).
6. Serve the cached dashboard while rebuilding it in the background (API-002).
7. Set `JOBS_ENABLED=false` for local development, and use a separate development database (DEV-002).
8. Try Turbopack for `next dev` (DEV-001).
9. Reduce the session refresh to two round trips or fewer (API-001).
10. Wire the outlet switcher into queries, then prefetch main lists on link hover (FE-004, FE-003).

---

**Scope confirmation.** This report is the only file created. No application source, Prisma
schema, migration, configuration, environment file, dependency or database record was changed.
The isolated test database and the temporary network delay were local to this machine and have
been removed.
