# Phase 3 transaction audit

Bob's Momo CRM, 29 November 2026. Written before any Phase 3 code change.
Inputs: [Phase 1 audit](PHASE_1_PERFORMANCE_AUDIT.md), [Phase 2 log](PHASE_2_IMPLEMENTATION_LOG.md),
[Phase 2 results](PHASE_2_PERFORMANCE_RESULTS.md), and the current source.

## 0. Corrections to the Phase 3 brief

| Brief says | Actual |
|---|---|
| `docs/performance/…` | The documents are in `book/docs/performance/`. All three exist; Phase 3 documents go in the same folder. |
| `apps/api/src/modules/templates/templates.service.ts` | `apps/api/src/modules/tasks/templates.service.ts` |
| `apps/api/src/modules/shifts/shifts.service.ts` | `apps/api/src/modules/workforce/shifts.service.ts` |
| "Shared/web unit tests: 18/25 passed", "the 7 shared/web failures" | Phase 2 reported **18 shared tests and 25 web tests, all passing**. There were never 7 failures. Re-run below confirms 18/18 and 25/25. |
| Tenant / business restrictions on raw SQL | The schema has no tenant or business column. The isolation boundary is the **outlet** (`scope.outletIds`). Every new statement keeps the outlet checks that exist today. |

## 1. Method

- **Environment:** isolated PostgreSQL 16 test database (WSL), `tc netem` 50 ms each way on
  the database link (≈100 ms round trip), `DB_POOL_SIZE=3`, built API (`apps/api/dist`),
  `SLOW_QUERY_MS=1` so every statement is logged (SQL text only, never parameters).
- **Benchmark script:** session scratchpad `bench3.ts`. Each scenario runs 3 times, sequentially.
  - **Statements:** log lines produced by that request.
  - **Transaction time:** sum of logged statement times from `BEGIN` to `COMMIT`.
  - **Busy connections:** peak non-idle sessions in `pg_stat_activity`, sampled during the request.
- **Not production:** these numbers describe the test setup only. The ratio of statements is
  what carries over to production; absolute times scale with the real round trip.

## 2. Test baseline (unchanged code, 29 Nov 2026)

| Suite | Result |
|---|---|
| Shared | 18 pass, 0 fail |
| Web | 25 pass, 0 fail |
| API (`DB_POOL_SIZE=3`) | 477 pass, 5 skip, **9 fail**. All 9 failures are in `notifications.e2e.test.ts`: 4 dispatcher, 3 inbox, 1 preferences, 1 low-stock digest. |

**Why `notifications.e2e` fails.** The WSL test machine's clock was measured 131 s behind
Windows today (`date -u` on both). Phase 2 showed that 8 of these 9 tests pass when the
test's time margin is widened. The low-stock digest test fails either way. That digest
failure is **pre-existing and unexplained**; it is classified as such, not as caused by
clock skew. (The API pass count is 477 rather than Phase 2's 473 because
`db-connections.e2e` runs when `DB_POOL_SIZE` is set.)

## 3. Baseline measurements (≈100 ms round trip, pool 3, median of 3)

| Scenario | Request | Statements | Transaction | Busy conns |
|---|---|---|---|---|
| Purchase create, 1 line | 1,669 ms | 15 | 1,327 ms | 1 |
| Purchase create, 6 lines | 4,170 ms | 40 | 3,866 ms | 1 |
| Purchase create, 12 lines | 7,393 ms | 71 | 6,905 ms | 1 |
| Purchase void, 6 lines | 3,648 ms | 35 | 3,459 ms | 1 |
| Purchase void, 12 lines | 6,762 ms | 65 | 6,494 ms | 1 |
| Checklist submit, 8 items (2 failures) | 2,197 ms | 21 | 1,832 ms | 1 |
| Checklist submit, 60 items (10 failures) | 10,150 ms | 97 | 9,558 ms | 1 |
| Template update, 8 items | 1,575 ms | 14 | 1,224 ms | 1 |
| Template update, 60 items | 6,796 ms | 65 | 6,505 ms | 1 |
| Shift create, single | 832 ms | 7 | 407 ms | 1 |
| Shift bulk, 4 shifts | 1,873 ms | 18 | 1,829 ms | 1 |
| Shift bulk, 40 shifts | 16,808 ms | 162 | 16,465 ms | 1 to 2 |

All requests succeeded (first-run outliers excluded from medians: purchase 1-line 2,915 ms
and checklist 8-item 3,123 ms, both cold connections). The Phase 2 run measured 5,664 ms for
a 6-line purchase on different items and a fresh pool; today's figure is the baseline for
Phase 3 comparisons.

Each statement costs one ~100 ms round trip, and statements inside a transaction are
strictly sequential. Transaction time is therefore close to *statements × round trip*.
This holds in every row above.

---

## 4. Workflow A: purchase create (`purchase.service.ts` `create`)

| Field | Finding |
|---|---|
| Current implementation | Outside the transaction: vendor read, optional request read, one batched price-history read. Inside: document number (row-locked counter); purchase insert; line insert (one multi-row INSERT); purchase re-read with includes; price history `createMany`; then **for each line** `inventory.applyTransaction`; optional conditional request update; outbox insert. |
| Query pattern | Per line, 5 statements: item `findUnique`; `INSERT … ON CONFLICT DO NOTHING` (ensure stock row); `SELECT … FOR UPDATE` (lock); ledger insert; balance update. The low-stock branch never fires for `RECEIVED` (stock only rises). |
| Sequential operations | All. Each line's lock must precede its ledger row and balance update. Lines do not depend on each other: line item ids are unique, because the shared schema refuses duplicate `itemId`s. |
| Round trips | 9 + 5 × lines, plus 2 before the transaction (12 lines: 71 measured). |
| Transaction duration | 1,327 / 3,866 / 6,905 ms for 1 / 6 / 12 lines. |
| Bottleneck | The per-line loop (60 of 71 statements at 12 lines) and the in-transaction re-read used only to build the response. |
| Duplicate item ids | **Confirmed rejected** by `createPurchaseSchema` (`The same item appears twice`). |
| Lock order | **Confirmed issue.** Locks are taken in line order. Purchase X with lines [A, B] and purchase Y with [B, A] can deadlock; PostgreSQL aborts one with a 500. No corruption, but a failed save. |
| Unknown item id | **Confirmed issue.** The line insert fails its foreign key (P2003), which the global filter turns into a 500, before the inventory check could return `INVENTORY_ITEM_NOT_FOUND`. |
| Idempotency | `Idempotency-Key` replay is read-then-write in Redis. Two *simultaneous* identical submits can both miss and both record. Not a database transaction issue; out of Phase 3 scope, recorded in §9. |
| Proposed optimisation | (1) Read vendor, request, items (with unit) and the latest prices in parallel before the transaction (independent reads). (2) Add a batch `applyTransactions` to `InventoryService` that keeps every existing rule: item active check, date limits, sign, negative-stock block, reason requirement, opening check, low-stock crossing with cooldown. Its statements: one `INSERT … SELECT unnest … ON CONFLICT DO NOTHING` for all stock rows; one `SELECT … FOR UPDATE` over all rows **ordered by id**; one ledger `createManyAndReturn`; one `UPDATE … FROM (VALUES …)` for all balances; alerts batched only when they fire. (3) Build the response from data already in hand instead of re-reading inside the transaction. `applyTransaction` (manual stock entry) becomes a batch of one, so there is still exactly one code path that moves stock. |
| Expected statements | Transaction: 11 (+1 with a request), independent of line count. |
| Risk | High: stock and money. Mitigation: same row locks, now in a consistent order; balances computed from the locked rows exactly as before; ledger `balanceAfter` chained per item; one transaction for all writes, so a failure rolls back everything. |
| Expected benefit | 12 lines: ~71 statements to ~15; transaction ~6.9 s to ~1.1 s. Removes the deadlock and the 500 on an unknown item. |
| Verification | Response equals `GET /purchases/:id` (contract); stock equals the sum of the ledger; two concurrent purchases on overlapping items in opposite order both succeed with correct totals; create + void on the same item; inactive or unknown item rolls back everything; existing purchase e2e suite. |

## 5. Workflow B: purchase void (`purchase.service.ts` `void`)

| Field | Finding |
|---|---|
| Current implementation | Read the purchase with includes outside the transaction. Inside: conditional claim `UPDATE … WHERE status = 'RECORDED'`; per line `applyTransaction` (an `ADJUSTMENT` of minus the quantity); re-read with includes. |
| Query pattern | 3 + 5 × lines statements, + 2 per line that crosses the reorder level (outbox insert + `lastAlertAt`). |
| Double void | **Confirmed protected.** The claim is conditional, and the existing `concurrent void` e2e test proves only one of two simultaneous voids succeeds. |
| Duplicate items | Not possible for purchases recorded through the API (schema refuses them). Purchases imported by other means could contain them. The batch method must chain the running balance per item, so it handles them correctly either way. |
| Ledger correctness | One compensating `ADJUSTMENT` row per line, `balanceAfter` from the locked balance. `ADJUSTMENT` may go negative by design (documented in code). Price history deliberately untouched. |
| Round trips | 12 lines: 65 measured. |
| Transaction duration | 3,459 / 6,494 ms for 6 / 12 lines. |
| Bottleneck | Per-line loop (60 of 65) and the in-transaction re-read. |
| Proposed optimisation | Same batch method. Build the response from the pre-read purchase plus the values the claim wrote (status, `voidedAt`, reason). The item active flag needed by the existing inactive-item rule comes from the pre-read include (one extra column). |
| Expected statements | Transaction: 6 (+2 if any alert fires), independent of line count. |
| Risk | High: reverses stock. The claim stays the first statement, so a second void still fails before touching stock. |
| Expected benefit | 12 lines: ~6.5 s to ~0.6 s of transaction. |
| Verification | Existing concurrent-void tests; stock after create + void equals stock before; ledger replays to the balance; void response equals `GET` after the void. |

## 6. Workflow C: checklist submit (`tasks.service.ts` `submitChecklist`)

| Field | Finding |
|---|---|
| Current implementation | Outside the transaction, in sequence: task with template items; attachment ids; store manager. Validation in memory. Inside: one upsert per result; for each FAIL on a `failCreatesTask` item, `findFirst` for an existing follow-up, then task insert and outbox insert; parent status update; results re-read. |
| Round trips | 3 + 2 + results + 3 × new follow-ups (60 items, 10 failures: 97 measured). |
| Transaction duration | 1,832 ms (8 items) / 9,558 ms (60 items). |
| Partial submission | **Not supported.** Every template item must be answered (`CHECKLIST_INCOMPLETE`). Resubmitting a `COMPLETED` task is allowed and overwrites the answers (upsert). |
| Duplicate results in one body | Not refused by the schema. The upsert loop makes the last one win; the follow-up title check makes a second FAIL a no-op. |
| Duplicate submissions | **Suspected race, disproved.** The follow-up check is a `findFirst` under READ COMMITTED, which looked unprotected. But each result upsert runs *before* it and locks its `(taskId, templateItemId)` row, so a second submit waits until the first commits. A test with 4 simultaneous submits on the old code produced exactly one set of follow-ups, both at local speed and at ≈100 ms. *(Corrected after testing; the first draft of this audit called it confirmed.)* The rewrite keeps the serialisation explicit: it locks the task row first. |
| Status race | **Confirmed (minor).** The submittable-status check runs before the transaction, so a task cancelled between check and commit is marked `COMPLETED`. |
| Proposed optimisation | (1) Make the parent update the **first** statement, conditional on a submittable status. It takes the task's row lock, which serialises concurrent submits so the second sees the first's follow-ups; a task cancelled in the meantime now gets the existing `TASK_INVALID_TRANSITION`. (2) One parameterised `INSERT … VALUES … ON CONFLICT ("taskId","templateItemId") DO UPDATE` for all results (last-wins de-duplication in memory first, as the loop did). (3) Follow-ups: one read of existing follow-ups by title, one `createManyAndReturn` for the new ones, one outbox `createMany`. (4) Run the attachment and store-manager reads in parallel. |
| Expected statements | Transaction: 4 with no new follow-ups, 7 with any, independent of item count. |
| Risk | Medium: audit trail. The parent update moves from last to first, but stays inside the same transaction, so nothing becomes visible before commit. |
| Expected benefit | 60 items: transaction ~9.6 s to ~0.7 s. |
| Verification | Existing tasks e2e; two concurrent submits create one set of follow-ups; resubmission updates answers without new follow-ups; cancelled task refused; response unchanged. |

## 7. Workflow D: template update (`tasks/templates.service.ts` `updateTemplate`)

| Field | Finding |
|---|---|
| Current implementation | Read the template and items outside. Inside: template update; if items are given: compute the dropped items from the **outside** read, find which have results, delete the unused ones, then **one upsert per item**; re-read. |
| Round trips | 5 + items (60 items: 65 measured). |
| Transaction duration | 1,224 ms (8) / 6,505 ms (60). |
| Partial updates | Not possible: one transaction. |
| Concurrent updates | **Confirmed issue.** There is no lock held across the read and the deletes. Two concurrent edits both compute "dropped" from the same old list, and the result interleaves upserts from both: a mix of both item lists, which neither editor asked for. When the request changes only `items`, the template `update` has nothing to write. |
| Proposed optimisation | Lock the template row first (`SELECT … FOR UPDATE`; no row means the existing 404). Then do the drop in one `DELETE … WHERE sortOrder <> ALL(…) AND NOT EXISTS (results)`, computed under the lock. Then one multi-row `INSERT … ON CONFLICT ("templateId","sortOrder") DO UPDATE`, and one re-read. The outside read becomes unnecessary. |
| Expected statements | 5 to 6, independent of item count. |
| Risk | Low to medium. History-protection rule unchanged: items with results are never deleted. |
| Expected benefit | 60 items: ~6.5 s to ~0.6 s. |
| Verification | Existing template tests; concurrent updates end as exactly one editor's list; used items survive removal. |

## 8. Workflow E: bulk shifts (`workforce/shifts.service.ts` `bulk`)

| Field | Finding |
|---|---|
| Current implementation | One transaction; for each shift, `createOne`: employee `findUnique`, overlap `findFirst` (half-open interval, `SCHEDULED` only), insert, then re-select with the employee include. |
| Round trips | 2 + 4 × shifts (40 shifts: 162 measured; the schema allows 200, about 80 s at this latency). |
| Transaction duration | 1,829 ms (4) / 16,465 ms (40). |
| Duplicate and overlap checks | Overlap with existing shifts: checked. Overlap within the same batch: checked, because each insert is visible to the next check in the same transaction. Exact duplicates are also blocked by `@@unique([employeeId, shiftDate, startsAt])`. |
| Concurrent bulk requests | **Confirmed race.** Two simultaneous requests for the same employee each check, see no clash, and both insert overlapping shifts. Different start times pass the unique key; identical start times hit it and return a 409 `COMMON_CONFLICT`. Single `create` has the same race (it has no transaction). |
| Availability | Leave and attendance are **not** consulted by shift creation today. Not changed (no new rules). |
| Proposed optimisation | Inside one transaction: one read of all named employees with `FOR NO KEY UPDATE`, ordered by id. This serialises shift writers for the same employees without blocking foreign-key inserts such as attendance punches. Then one overlap read for all of them, overlap checks in memory in the original order (same first error, same message), one `createManyAndReturn`, and employee names from the first read. Single `create` routes through the same code as a batch of one, so it gets the same protection. |
| Expected statements | 5, independent of shift count. |
| Risk | Medium: scheduling rules. The overlap rule and error order stay identical; the error for a clash *inside the batch* reports the id the earlier shift would have had (it was never committed in either version). |
| Expected benefit | 40 shifts: ~16.5 s to ~0.5 s. |
| Verification | Workforce e2e; two concurrent overlapping bulks: one succeeds, one gets `SHIFT_OVERLAP`, no overlap stored; intra-batch overlap refused; outlet scope refusal unchanged. |

## 9. Cross-cutting

- **`sizedTxOptions`:** keep it on the five call sites until the after-measurements show the
  transactions are size-independent. It only raises the ceiling; it is not the fix. Removing
  it is judged in the implementation log from the measured worst case.
- **Connection pressure:** batching moves the same work into fewer statements on one
  connection. The only new parallelism is independent reads before the transaction:
  4 in purchase create, 2 in checklist submit. That is bounded by the pool, the same pattern
  the dashboard uses.
- **Raw SQL:** used only where Prisma has no batch form: multi-row upsert, `UPDATE … FROM VALUES`,
  set-based lock, `DELETE … NOT EXISTS`. Everything is parameterised through `Prisma.sql`
  tagged templates. Outlet checks stay in the service before the transaction, as today.
- **No schema change is needed** for any proposal.
- **Out of scope, recorded:**
  - concurrent identical purchase submits with the same `Idempotency-Key` (Redis read-then-write);
  - the low-stock digest test failure;
  - the WSL clock skew.

## 10. Confirmed versus assumed

| Confirmed (read in code and/or measured) | Assumed |
|---|---|
| Statement counts and timings in §3 (log); per-line patterns (log); duplicate-item refusal (schema); double-void protection (e2e test). Reproduced on the old code by the new tests: unknown item → 500; void racing a new bill on the same items → deadlock 500; two template edits at once → deadlock 500; two overlapping shift rosters at once → both stored. Checklist follow-up race: **not** reproducible (see §6). | That production statement cost is close to one round trip, as in Phase 1; that purchases with duplicate items do not exist in production (the batch code does not rely on it) |
