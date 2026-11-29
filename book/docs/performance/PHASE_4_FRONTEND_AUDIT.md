# Phase 4A frontend performance audit

Bob's Momo CRM, 29 November 2026. Audit only: no application source, dependency or API
change was made. Earlier phases: [Phase 1 audit](PHASE_1_PERFORMANCE_AUDIT.md),
[Phase 2 log](PHASE_2_IMPLEMENTATION_LOG.md), [Phase 3 results](PHASE_3_PERFORMANCE_RESULTS.md).

> The brief asks for `docs/performance/`. This repository keeps the performance documents in
> `book/docs/performance/`, so this file is here with the others.

## 1. Executive summary

The frontend is not slow because of React. Every interaction measured costs a few milliseconds
of main-thread time, and a client-side route change completes in 12 to 70 ms. **What the user
waits for is the API call behind each first visit** (0.4 to 1.1 s at a 100 ms database round
trip) and, on a cold load, **about 0.8 MB of oversized images and fonts**.

The confirmed problems worth fixing, in order of user impact:

1. **The logo is a 484 KB, 1562 × 1562 PNG** shown at 28 to 36 px high on every signed-in page
   (FE4-001).
2. **Search boxes on Employees, Task board and User management send one request per keystroke**
   and flash the loading skeleton each time; Vendors and Inventory items already debounce
   (FE4-003).
3. **The login page downloads 311 KB of TrueType fonts and the banner image twice** (FE4-002).
4. **Sign-out waits 1.8 s for the API** before anything changes on screen (FE4-006).
5. **The outlet switcher still does nothing** and costs a request on every load for
   multi-outlet users (FE4-004, carried from Phase 1 FE-004).

**Found during the audit, outside Phase 4's remit:** the Sales list, Sales entry and Messages
pages call API routes that do not exist (`/sales…`, `/messages/conversations`; the API serves
`/sales-entries` and `/messages`), so those pages show "Could not load this" (FE4-005). This is a
correctness defect, not a performance one, and needs its own decision.

What is **not** recommended, because the evidence does not support it: adding `loading.tsx`
files (the route already changes in under 70 ms; the wait is data, not code), converting pages
to server components, memoisation work, raising stale times globally, or virtualising tables
(largest page measured: 1,681 DOM nodes).

## 2. Current frontend architecture

| Aspect | Current state (verified in code) |
|---|---|
| Routes | 67 `page.tsx`: 66 client components, 1 server (`/employee/login`, a redirect) |
| Layouts | Root `app/layout.tsx` (providers, Poppins); `(auth)/layout.tsx` (Helvetica, banner); `(app)/layout.tsx` (session gate → `AppShell`) |
| Route loading/error UI | No `loading.tsx`. `(app)/error.tsx`, `(app)/not-found.tsx`, `app/global-error.tsx` |
| Global providers | `WebVitalsReporter` → `QueryProvider` → `AuthProvider` → `ToastProvider` |
| Shell | Sidebar (desktop), bottom tab bar + sheet (mobile), top bar with outlet switcher, notification bell, user menu, Ctrl+K search palette |
| Data fetching | TanStack Query in the browser, 91 `useQuery` and 69 `useMutation` calls; one fetch wrapper (`lib/api.ts`) attaches the in-memory token and handles 401 → single shared refresh |
| State | React Query cache, component state, `react-hook-form` + zod on larger forms. No global store |
| Session | Access token in memory; refresh cookie; the refresh response carries the profile (Phase 2), so boot is refresh → page data |
| Icons | Hand-drawn SVG set (`components/ui/icons.tsx`); Font Awesome on `/dashboard` and `/admin` only |
| Charts | Hand-written SVG (`features/analytics/charts.tsx`), no chart library |

**Global work across routes.** The shell runs three queries on every signed-in page load:
`/notifications/unread-count` (polled every 60 s, paused in background tabs), `/outlets` (only
for multi-outlet accounts, for the switcher), and the page's own data. Providers keep stable
values (`AuthProvider` memoises its context; the shell memoises the filtered navigation). No
provider was found causing work on unrelated routes.

## 3. Route and component analysis

**Bundles (production build, 29 Nov, unchanged since Phase 1):**

| Measure | Size (gzip) |
|---|---|
| JavaScript shared by all routes | 103 kB (React/Next runtime 54 kB + 46 kB) |
| Typical module page, first load | 122 to 160 kB |
| Largest: `/dashboard` | 182 kB |
| Smallest app pages: `/purchases`, `/reports` hubs | 113 kB |

What makes `/dashboard` the largest (chunk breakdown):
- Font Awesome: 17.9 kB, loaded only by `/dashboard` and `/admin`;
- the shared permission catalogue (`@bobs-momo/shared`): 17.5 kB, also on most module pages;
- zod: 14.5 kB, shared by most module pages.

The largest source files are `receive-stock-flow.tsx` (1,365 lines), `sales/entry` (576),
`dashboard` (560) and `purchases/records/new` (518). Size alone is not a finding; their
interaction costs were measured (section 9) and are small.

## 4. Navigation performance findings

Measured in a production build (method in section 12). **Route change** is the time from the
click until the URL and page component switch; **content** is the time until no skeleton is left
in `<main>`.

| Module | First visit: route / content | API calls (first visit) | Return visit: content | API calls (return) |
|---|---|---|---|---|
| Inventory | 69 / 1,074 ms | 1 (979 ms) | 24 ms | 0 |
| Employees | 17 / 672 ms | 1 (645 ms) | 22 ms | 0 |
| Tasks | 27 / 264 ms | 1 (223 ms) | 12 ms | 0 |
| Vendors | 16 / 453 ms | 1 (430 ms) | 13 ms | 0 |
| Dashboard | n/a (cached) | 0 | 30 ms | 0 |
| Purchases / Reports / Admin hubs | 16 to 36 ms | 0 | n/a | 0 |
| Sales | 45 / 92 ms | 3, two fail (404) | 93 ms | 2 (refetch; errors are not cached) |

Findings:
- **Route transitions do not wait for the API.** The new page renders its header and skeleton in
  12 to 70 ms. The remaining wait is exactly the data request.
- **Shared layouts are retained.** The shell does not remount between modules; no layout
  request repeats.
- **Query cache is reused.** Return visits inside the stale time make no request and render in
  12 to 30 ms.
- **No duplicate requests during navigation.** Zero duplicates on every route measured.
- **Prefetching:** Next prefetches route code for visible links (`rsc` requests seen); there is
  no data prefetch. The only way to shorten first-visit content is to start the data request
  earlier (on link hover or focus), which saves at most the hover-to-click time, typically
  100 to 300 ms on desktop and nothing on touch screens. See FE4-007.
- **`loading.tsx` would not help.** All pages are client components that render instantly on
  navigation; `loading.tsx` only covers server rendering and code loading, which already take
  under 70 ms.

## 5. Initial rendering findings

**Cold load of the login page** (empty cache):

| Resource | Transfer |
|---|---|
| Helvetica Regular + Bold (TTF via `next/font/local`) | 160 + 151 KB |
| Banner image, fetched twice: `w=640` (preload) and `w=1920` (img) | 35 + 146 KB |
| JavaScript (shared + page) | ≈ 120 KB |
| Logo (prefetched for the app shell) | 484 KB |
| **Total** | **≈ 1.3 MB** |

**Reload of the dashboard while signed in** (warm HTTP cache, 3 KB transferred):

| Step | Start → end |
|---|---|
| `/auth/refresh` (boot) | 357 → 1,498 ms |
| `/analytics/dashboard`, `/outlets`, `/notifications/unread-count` in parallel | 1,534 → 2,161 ms |
| Dashboard usable | ≈ 2,055 ms |

- **Boot chain:** the page waits for the refresh (one request, Phase 2 removed `/auth/me`) and
  then fetches its data. The refresh's 1.1 s is server time (statements at a 100 ms round trip),
  not frontend work.
- **Layout shift:** CLS 0 on the dashboard reload. Skeletons are sized like the content.
- **Dashboard:** one request feeds every widget, so no widget waits on another (section 7).
- **Error and empty states** exist on every list page checked.

## 6. React Query findings

**Defaults** (`lib/query.ts`):
- `staleTime` 5 min, `gcTime` 30 min;
- no refetch on window focus;
- no retry on 4xx; mutations are not retried.

| Check | Finding |
|---|---|
| Query keys | Factories per module (`inventoryKeys`, `purchaseKeys`, `workforceKeys`, `taskKeys`, `analyticsKeys`, `accessKeys`, …). Keys include every filter; stable across renders (verified: no refetch on return visits) |
| Duplicate keys for identical data | `/outlets` is cached under 3 keys: `['admin','outlets']` (switcher and admin page), `['analytics','outlets']` (report filters), `['admin','outlets-active']` (access editor). A fourth source, `useOutlets()`, derives outlet names from a 100-row stock page. Up to 3 identical requests per session (FE4-008) |
| Invalidation | Prefix-based and module-scoped; purchase and receive mutations also invalidate `['inventory']`; sales invalidates `['analytics']`. Not over-broad: no `invalidateQueries()` without a key |
| Optimistic updates | None. Server-confirmed `setQueryData` only on admin position and access edits. Correct for financial and stock data |
| `placeholderData` | Used on paged lists in inventory, purchases, vendors, access editor, so page changes do not flash. Missing on Employees, Task board, User management (FE4-003) |
| Polling | Bell 60 s (every page); attendance board 30 s; message thread 15 s; messages and notifications lists 60 s. React Query pauses intervals in background tabs. Reasonable; no change proposed |
| Errors | Failed queries are not cached, so a broken endpoint is re-requested on every visit (seen on Sales) |
| Dependent queries | `enabled` used correctly (switcher only for multi-outlet accounts, report pages only with a valid range) |
| Cache isolation | Keys carry no user or outlet id. Isolation relies on `queryClient.clear()` at sign-out and on lost session (`lib/auth.tsx`), and on the login page redirecting a signed-in user away, so a second user cannot sign in on top of a first. Verified: after sign-out, the profile cache was empty and the app was on `/login` |

**Module query strategy** (recommendation; applying it is Phase 4B):

| Module | Data sensitivity | Current | Recommended |
|---|---|---|---|
| Reference data: categories, units, outlets, permission catalogue | Changes rarely, admin-only edits | 5 min to ∞ | Keep |
| Inventory stock levels | Moves with every receipt and sale, by other users | 5 min (default), invalidated by own mutations | 30 to 60 s plus refetch on focus, so a manager sees another user's receipt |
| Purchases, vendors | Own mutations invalidate | 5 min | Keep |
| Attendance board, punch page | Live | 15 to 30 s, refetch on focus | Keep |
| Tasks board | Shared, changes during shift | 5 min, refetch on focus | Keep |
| Dashboard | Server caches and serves stale (Phase 2) | 60 s | Keep |
| Reports | Historical ranges | 2 min | Keep |
| Notifications, messages | Live | 10 to 60 s polling | Keep |
| Session, permissions | Security | Not in Query; refreshed with each token | Keep |

## 7. Dashboard findings

- **One request** (`/analytics/dashboard`) returns every figure; the server builds and caches it
  (Phase 2 serve-stale). Widgets cannot wait on each other, and nothing is requested twice.
- Charts are SVG computed from at most a 30-point series; no measurable render cost.
- Permission variants: tiles and actions are gated with `useCan`; the API decides what figures
  the response contains. The cache key has no user component, and the cache is cleared at
  sign-out.
- The dashboard does not read the outlet switcher (it does nothing; FE4-004).
- Cost on top of other pages: Font Awesome (17.9 kB) and the shared chunks (section 3).
- **No dashboard change is recommended** beyond FE4-001 (logo) and, optionally, FE4-009.

## 8. Form and interaction findings

Main-thread time from the event to the next layout, in the production build:

| Interaction | Time |
|---|---|
| Purchase record: add or select a line | 1.0 to 1.9 ms |
| Purchase record: keystroke in an amount field | 20 ms on the first, then 0.1 to 0.2 ms |
| Search palette: open / close | 1.8 / 2.2 ms (median) |
| Search palette: typing | 6.5 ms median, 29 ms max |

- Every file with a mutation shows a pending state on its button (`Button pending`), which also
  prevents a double tap. Mutations send an `Idempotency-Key`.
- **Search requests per keystroke** (typing a 5 to 6 letter word at 120 ms per key):

  | Page | Requests | Skeleton flash |
  |---|---|---|
  | Employees | 5 | Yes |
  | Task board | 4 | Yes |
  | User management | 1 per key, from the first letter (code) | Yes (code) |
  | Vendors (debounced) | 1 | No |

  A shared `useDebounced` already exists in `features/inventory/fields.tsx` (FE4-003).
- **Sign-out**: `logout()` awaits `POST /auth/logout` (1.84 s measured) before clearing the
  session and leaving the page, so the button appears to do nothing (FE4-006).
- **Sign-in**: 2.43 s from submit to a usable dashboard: login request 1.79 s (password
  hashing and statements, server side), then the dashboard 0.52 s.
- **Sales entry** could not be exercised: its API calls return 404 (FE4-005).

## 9. Bundle and asset findings

| Asset | Where | Size | Display size |
|---|---|---|---|
| `public/assets/logo.png` | Every signed-in page (raw `<img>`, twice in the shell) and prefetched on login | 484 KB, 1562 × 1562 px | 28 to 36 px high |
| Helvetica Regular, Bold (TTF) | Login, signup, change-password | 311 KB transfer | n/a |
| Banner PNG (2.1 MB source) | Login background via `next/image` | 35 + 146 KB (two sizes fetched) | Full screen |
| Poppins, 5 weights (400 to 800) | Every page | Small (woff2) | Carried from Phase 1 FE-005 |
| Font Awesome | `/dashboard`, `/admin` | 17.9 kB JS | Duplicates the in-house icon set |

No third-party scripts. No dynamic imports; none are needed for the measured sizes.

## 10. Mobile findings

At 375 × 812 on ten representative pages (dashboard, stock, employees, attendance history,
purchase list and form, receive stock, roster, user management, task board):
- no horizontal page overflow and no element off-screen outside a scroll container;
- 286 to 573 DOM nodes per page, except User management (1,681);
- bottom tab bar and "More" sheet as designed.

The mobile-specific cost is the same oversized logo and fonts, which matter more on a phone
connection. Touch has no hover, so hover-based data prefetch would not help phones.

## 11. Performance baseline

**Environment:**
- production build (`next build` + `next start`) of a scratch copy of `apps/web`, pointed at
  the API on the isolated test database;
- 100 ms injected database round trip (as in Phases 2 and 3), `DB_POOL_SIZE=3`;
- the built-in browser, signed in as the owner;
- browser to API is localhost, so **production adds one browser-to-Railway round trip per
  request**, which is still unmeasured (INF-001).

| Workflow | Baseline |
|---|---|
| Login to dashboard usable | 2,429 ms (login API 1,794 ms) |
| Dashboard warm navigation | 30 to 45 ms, 0 requests |
| Dashboard reload (warm HTTP cache) | ≈ 2,055 ms (refresh 1,141 ms + data 516 ms) |
| Inventory navigation, first / return | 1,074 / 24 ms |
| Employees navigation, first / return | 672 / 22 ms |
| Attendance navigation | 15 ms (owner has no employee record, so no data; not representative) |
| Purchase form interaction | ≤ 2 ms per action |
| Sales form interaction | Not measurable: page broken (FE4-005) |
| Search / filter | Employees: 5 requests per word; Vendors: 1 |
| Modal open / close (search palette) | 1.8 / 2.2 ms |
| Sign-out to login screen | ≈ 1.84 s |
| CLS (dashboard reload) | 0 |
| Cold login page transfer | ≈ 1.3 MB |
| Bundles | 103 kB shared; 113 to 182 kB per route |
| API calls across 52 static pages | 47, of which 4 fail with 404; 0 duplicates |

**Test baseline before any Phase 4 change:**
- shared 18/18, web 25/25;
- web typecheck (`bun run --cwd apps/web typecheck`) passes;
- lint (`eslint apps/web packages/shared`): 2 errors, the same pre-existing ones in
  `features/inventory/receive-stock-flow.tsx`;
- production build passes.

**Not measured (stated, not estimated):**
- LCP and INP: the browser pane was hidden during the run, and hidden pages do not report
  paint or input timings. The Phase 2 Web Vitals endpoint collects both from real users;
- Lighthouse and the React Profiler: not available in this environment;
- production latency.

## 12. Prioritised issue register

### Confirmed

| ID | Priority | Module | Problem | Evidence | Root cause | Proposed fix | Expected benefit | Risk | Verification |
|---|---|---|---|---|---|---|---|---|---|
| FE4-001 | P1 | App shell, all signed-in pages | Logo downloads 484 KB | Resource timing: `logo.png` 483.8 KB; 1562 × 1562 px; rendered 28 to 36 px high | Unresized source image in a raw `<img>` | Add a resized logo (about 2× display size, PNG or WebP) and point the two shell `<img>` tags at it; keep `logo.png` for any other use | About −470 KB on every cold load; biggest single cold-load win on phones | None functional; check sharpness on high-DPI screens | Cold-load transfer before/after; visual check |
| FE4-002 | P1 | Login, signup, change-password | 311 KB of TTF fonts; banner fetched at two sizes | Resource timing: two `.ttf` 160 + 151 KB; banner `w=640` and `w=1920` | TTF instead of WOFF2; two image sizes requested (preload and render disagree) | Convert the two Helvetica files to WOFF2; give the banner `Image` an explicit `sizes` so one size loads | Fonts: the TTFs already travel gzipped (301 KB → 160 KB each), so WOFF2 saves less than its usual ratio; estimate up to about −100 KB, to be measured after conversion. Image: −35 KB on the first screen every new user sees | Font must look identical; licence unchanged | Cold login transfer; visual comparison |
| FE4-003 | P1 | Employees, Task board, User management | One request and a skeleton flash per keystroke | 5 requests for "ramesh", 4 for "clean"; User management has no minimum length (code) | No debounce, no `placeholderData` | Reuse the existing `useDebounced` and `placeholderData: (prev) => prev`, as Vendors and Inventory items already do | 4 to 5 requests → 1 per search; no flash | Low: search behaviour and minimum lengths unchanged | Repeat the typing test; page tests |
| FE4-006 | P2 | Sign-out | Nothing visible for 1.8 s after "Sign out" | `/auth/logout` 1,841 ms, then redirect | `logout()` awaits the API before clearing and navigating | Clear local state and navigate at once; send the logout request without waiting (keepalive) | Sign-out instant (≈ 1.8 s saved at test latency) | Same as today if the request fails (the refresh cookie stays valid either way) | Timing; auth regression; cookie revoked server-side (API log) |
| FE4-004 | P2 (functional) | Outlet switcher | Choosing an outlet changes nothing; `/outlets` requested on every load for multi-outlet accounts | `selectedOutletId()` has no callers; comment says no `/outlets` endpoint, but `GET /outlets` now exists | Selection never reaches queries | **Needs a business decision first:** should the switcher filter every module, set form defaults, or be removed? Then put the outlet into query keys and requests | Correctness, not speed | Medium: touches many queries and outlet isolation | Outlet-switch regression per module |
| FE4-005 | P0 (correctness, outside Phase 4) | Sales list, Sales entry, Messages | Pages show "Could not load this" | 404 on `/sales`, `/sales/summary`, `/sales/{outlet}/{date}`, `/messages/conversations`; API routes are `/sales-entries` and `/messages` | Web and API route names differ | Decide which side is right, then align (likely the web paths). Not a performance change | Pages work | Medium: sales entry writes financial data | API contract test per route |
| FE4-008 | P3 | Outlet names | Same `/outlets` data cached under 3 keys, plus a 100-row stock page used only for names | Code; `/outlets` seen on dashboard, admin and report loads | Three key factories for one endpoint | One key and one hook; `useOutlets()` reads `/outlets` | Up to 2 requests per session and one 100-row payload removed | Low | Request count on the affected pages |

### Suspected (needs confirmation)

| ID | Priority | Module | Suspicion | Why it is not confirmed |
|---|---|---|---|---|
| FE4-011 | P2 | Inventory stock lists | With the 5-minute default, a manager does not see another user's receipt for up to 5 minutes | Freshness, not speed; needs the business to say how fresh stock lists must be |

### Opportunities without a demonstrated problem

| ID | Priority | Opportunity | Note |
|---|---|---|---|
| FE4-007 | P3 | Start the main list query on sidebar link hover or focus | Saves the hover-to-click time on desktop only; no effect on phones. Worth it only for the 3 or 4 most visited modules |
| FE4-009 | P3 | Replace Font Awesome on dashboard and admin with the in-house icon set | −17.9 kB on two routes; visible icon change needs design sign-off |
| FE4-010 | P3 | Poppins: load only the weights used (Phase 1 FE-005) | Small; woff2 already |

### Requiring production data

| Item | Needed |
|---|---|
| Real LCP and INP | One week of the Phase 2 Web Vitals endpoint, p75 by route |
| Browser-to-API round trip | Railway and Vercel regions plus timings (INF-001, open since Phase 2) |
| Boot refresh time (1.1 s here) | Production `/auth/refresh` p95 from the API timings |

## 13. Recommended implementation sequence

1. **FE4-001 logo** and **FE4-002 login assets**: asset-only, no logic, the largest cold-load
   wins.
2. **FE4-003 search debounce**: three pages, reusing existing helpers.
3. **FE4-006 instant sign-out.**
4. **FE4-008 one outlets query.**
5. **After business decisions:** FE4-004 outlet switcher, FE4-011 stock freshness.
6. **Optional:** FE4-007, FE4-009, FE4-010.
7. **Separately, outside Phase 4:** FE4-005 broken sales and messages routes.

## 14. Risks and regression considerations

- **Cache isolation** depends on clearing at sign-out. FE4-006 must keep `queryClient.clear()`
  before navigating away.
- **Outlet switcher work** changes what data each query asks for; every module needs an
  outlet-isolation check against the API.
- **Asset changes** need a visual check on a phone and a high-DPI screen.
- **Debounce** must keep each page's minimum search length (2 characters on Employees and
  Tasks).
- No optimistic updates are proposed for stock, purchase, sales or attendance data.

## 15. Items that cannot be verified locally

- Real-user LCP and INP, and Lighthouse scores.
- Production network latency between browser, Vercel and Railway.
- Behaviour with production data volumes (lists here hold tens of rows).

## Audit notes

- During this audit the production build was first run inside `apps/web`, which also holds the
  `.next` folder of a `next dev` server that was already running on port 3000. That dev server
  now returns 500 on `/login` and `/dashboard` and needs a restart. All later builds used a
  scratch copy.
- Measurement scripts ran in the browser console and are not part of the repository.
