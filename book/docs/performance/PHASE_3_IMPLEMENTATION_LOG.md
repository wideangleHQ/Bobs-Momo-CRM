# Phase 3 implementation log

Bob's Momo CRM, 29 November 2026.
- Findings: [transaction audit](PHASE_3_TRANSACTION_AUDIT.md).
- Numbers: [Phase 3 results](PHASE_3_PERFORMANCE_RESULTS.md).

Everything ran against the isolated PostgreSQL 16 test database. Production was not touched:
no Supabase connection, migration, schema change, environment variable or infrastructure
change, and no dependency change.

## Principles applied

- **Same rules, same order.** Every check that ran per item still runs per item, in input
  order. Only the reads and writes are grouped. Where a check had to move, it is noted below
  with its effect.
- **One transaction still covers all related writes.** Nothing was moved out of a transaction
  except reads that had no lock before either.
- **Locks are taken first and in a fixed order** (by id). Two requests touching the same
  rows now queue instead of interleaving or deadlocking.
- **Raw SQL only where Prisma has no batch form:**
  - multi-row upsert;
  - `UPDATE … FROM unnest(…)`;
  - set-based `FOR UPDATE`;
  - `DELETE … NOT EXISTS`.

  All of it uses `Prisma.sql` tagged templates, so every value is a bound parameter. Arrays
  are passed through `unnest`, so the SQL text does not change with the row count and the
  prepared statement is reused. Outlet checks are unchanged: they still run in the service
  before the transaction.
- **`sizedTxOptions` kept, with constant sizes.** Each transaction now has a fixed statement
  count (5 to 12), so the timeout no longer grows with input. The helper stays because it
  also sets a 10 s wait for a pooled connection; Prisma's default is 2 s, and the contention
  test shows queues do form. Removing it would shorten that wait without evidence that it is
  safe.

---

## 1. Stock movement: `InventoryService.applyTransactions` (shared by A and B)

| | |
|---|---|
| **Files** | `apps/api/src/modules/inventory/inventory.service.ts`, `inventory.repository.ts` |
| **Functions** | New `applyTransactions(tx, inputs, actorId, items?)`. `applyTransaction` is now a batch of one, so manual stock entry, purchases and voids share a single code path. Repository: `lockStock` → `lockStocks`; `setBalance` and `markAlerted` → `writeBalances`; `createTransaction` → `createTransactions`; `createOutboxEvent` → `createOutboxEvents`. The old helpers were removed (no other callers). |
| **Previous pattern** | 5 statements per movement: item read; ensure stock row; `SELECT … FOR UPDATE`; ledger insert; balance update. Plus 2 when a low-stock alert fired. |
| **New pattern** | 1 item read, skipped when the caller passes items it already read. Then: one `INSERT … SELECT FROM unnest … ON CONFLICT DO NOTHING`; one `SELECT … FOR UPDATE OF s ORDER BY id`; one ledger `createManyAndReturn`; one `UPDATE … FROM unnest(ids, qtys, alerted)` that also stamps `lastAlertAt`. The outbox `createMany` runs only if an alert fired. |
| **Rules preserved** | Same per-movement checks, in this order: item exists → item active → date limits (future, 7-day backdate, opening today only) → reason required → (lock) → opening once per item per day → negative stock blocked for ISSUED/TRANSFER_OUT. `balanceAfter` comes from the locked balance; several movements of one item chain in input order. Low-stock alerts fire on a downward crossing only, with the 12 h cooldown tracked across the batch. |
| **Order change** | The reason check now runs before the lock rather than after the opening check. This has no visible effect for a single movement, because OPENING needs no reason. In a multi-movement batch, a "validation" error on a later line can now win over a "stock" error on an earlier line. Purchase lines cannot raise stock errors, so purchases are unaffected. |
| **Ledger timestamps** | Rows written together get `createdAt` 1 ms apart, in input order. Before, separate inserts were ~100 ms apart. Every `createdAt`-sorted ledger view keeps the same order. |
| **Concurrency** | Rows are locked in id order. This removes the deadlock between bills whose lines list the same items in different orders, which the old code reproduced as a 500. |

## 2. A. Purchase create: `PurchaseService.create`

| | |
|---|---|
| **File** | `apps/api/src/modules/purchase/purchase.service.ts` |
| **Before** | Sequential reads: vendor, request, latest prices. Transaction: number, purchase insert, line insert, re-read with includes, price history, then **5 statements per line**, request update, outbox. 12 lines: **71 statements**. |
| **After** | Reads in parallel, all independent: vendor, request, outlet code, items with unit, latest prices. The validation order is unchanged. Transaction: number → `applyTransactions` (validates items, then locks, ledger, balances) → purchase insert → lines `createMany` → price history `createMany` → conditional request update → outbox. **15 statements for any line count.** |
| **Why stock first** | A missing or retired item is now refused by name before any purchase row exists. Before, an unknown item id failed the line insert's foreign key and returned a **500**; it now returns **404 `INVENTORY_ITEM_NOT_FOUND`**. This is the only response change, and it is on invalid input only. |
| **Response** | Built from what was written: the inserted purchase row (DB values for totals and timestamps), the pre-read outlet code, vendor and item names, generated line ids, and balances from the batch. The re-read inside the transaction is gone. Test: the create response equals `GET /purchases/:id` field for field (`balanceAfter` aside, which only exists at write time). |
| **Tx options** | `sizedTxOptions(12)`, previously `6 + 7 × lines`. |

## 3. B. Purchase void: `PurchaseService.void`

| | |
|---|---|
| **Before** | Pre-read. Transaction: conditional claim, **5 statements per line**, re-read. 12 lines: **65 statements**. |
| **After** | Pre-read, now including `item.isActive`, which the existing rule needs. Transaction: conditional claim (still first) → `applyTransactions` with the pre-read items. **8 statements for any line count**, +1 if a low-stock alert fires. |
| **Response** | The pre-read row plus the three fields the claim wrote (`status`, `voidedAt`, `voidReason`). Purchases do not change after recording, and the claim proves this request owns the void. Test: the void response equals `GET` after the void. |
| **Double void** | Unchanged. The claim is the first write; 2 and 3 simultaneous voids give one 200 and the rest 409 `PURCHASE_ALREADY_VOIDED`, with stock reversed once. |
| **Tx options** | `sizedTxOptions(8)`, previously `3 + 7 × lines`. |

## 4. C. Checklist submit: `TasksService.submitChecklist`

| | |
|---|---|
| **File** | `apps/api/src/modules/tasks/tasks.service.ts` |
| **Before** | 3 sequential reads. Transaction: one upsert per answer; 3 statements per new follow-up; parent update; re-read. 60 items with 10 failures: **97 statements**. |
| **After** | Task read; attachments and store manager read in parallel. Transaction: a conditional parent update `updateMany(status IN submittable)`, run first so it takes the task row lock; one `INSERT … SELECT FROM unnest … ON CONFLICT DO UPDATE` for all answers; when there are failures, one read of existing follow-ups by title, one `task.createMany`, one `outboxEvent.createMany`; then the re-read. **11 to 12 statements for any checklist length.** |
| **Rules preserved** | All validation unchanged: template match, completeness, photo, note, NA. Last answer wins for a repeated item, de-duplicated in memory because one `ON CONFLICT` statement cannot update a row twice. One follow-up per title per audit; `followUpTasks` keeps one entry per failing answer, in body order, as before. Same follow-up fields: HIGH priority, store-manager assignee, 24 h due, verification required, outbox payload. Results with equal timestamps are returned in body order. |
| **Concurrency** | The suspected double follow-up race was **not real**; see the audit, §6. Locking the task row first makes the serialisation explicit. New, minor: a task cancelled between the pre-check and the transaction now gets the existing `TASK_INVALID_TRANSITION` 409 instead of being silently re-completed. |
| **Tx options** | `sizedTxOptions(8)`, previously `6 + 4 × answers`. |

## 5. D. Template update: `TemplatesService.updateTemplate`

| | |
|---|---|
| **File** | `apps/api/src/modules/tasks/templates.service.ts` |
| **Before** | Template read outside. Transaction: update; dropped items computed from the outside read; result check; delete; **one upsert per item**; re-read. 60 items: **65 statements**. |
| **After** | Transaction: `SELECT … FOR UPDATE` on the template (no row → the same 404); update only when a field is given; one `DELETE` of dropped items that have no results, computed under the lock; one `INSERT … SELECT FROM unnest … ON CONFLICT ("templateId","sortOrder") DO UPDATE`; re-read. **7 statements for any item count.** |
| **Rules preserved** | Items with recorded results are never deleted (`NOT EXISTS` on `TaskChecklistResult`). Items are matched by `sortOrder`, and a matched item keeps its id. Validation lives in the shared schema and is unchanged. |
| **Concurrency** | Two edits at once used to deadlock (reproduced as a 500) or interleave. Now the second waits and applies its whole list, so the result is always one editor's list. |
| **Tx options** | `sizedTxOptions(7)`, previously `5 + 2 × items`. |

## 6. E. Shifts: `ShiftsService.create` and `bulk`

| | |
|---|---|
| **File** | `apps/api/src/modules/workforce/shifts.service.ts` |
| **Before** | `createOne` per shift: employee read, overlap read, insert, re-select. 40 shifts: **162 statements**. Single create ran outside a transaction. |
| **After** | `createShifts(tx, dtos)`, used by both endpoints (single create is a roster of one). Statements: 1) `SELECT … FROM "Employee" WHERE id = ANY(…) ORDER BY id FOR NO KEY UPDATE`; 2) one read of the scheduled shifts of those employees within the roster's time span; checks in memory, in roster order; 3) one `createManyAndReturn`. **5 statements for any roster size.** |
| **Rules preserved** | Per shift, in order: outlet in scope → employee exists and is in scope → half-open overlap with existing shifts *and* earlier shifts in the roster. Night shifts cross midnight. The error message, code and first failing shift are the same; tests pin both orders. The response is in roster order with the same fields. |
| **Concurrency** | Two rosters naming the same employee used to both pass the overlap check and both insert (reproduced). Now the second waits on the employee row lock and its overlap read sees the first's shifts, so one request lands and the other gets `SHIFT_OVERLAP`. The same holds for a single create racing a bulk. |
| **Why this lock** | `FOR NO KEY UPDATE` conflicts with itself and with updates to the employee row, but not with the `KEY SHARE` locks that foreign-key inserts take (attendance punches, payroll rows). It serialises only shift writers for the same person, for the length of a 5-statement transaction. No new table or lock service was introduced. |
| **Small difference** | For an overlap *inside* one roster, `existingShiftId` names the id the earlier shift would have had. That shift was never committed in either version (the roster rolls back). |
| **Tx options** | `sizedTxOptions(5)`, previously `2 + 4 × shifts`. |

---

## Tests added

| File | Tests | What they pin |
|---|---|---|
| `apps/api/test/purchase-batch.e2e.test.ts` | 11 | Create and void response equal `GET`; ledger sums equal balances; `balanceAfter` per row; inactive item on line 3 rolls back everything; unknown item 404 with nothing written; conflict after stock moved rolls the stock back; 8 bills in opposite item order all save; void and new bill on the same items at once; 3 simultaneous voids; low-stock alert on a void (one event, stamp in UTC) |
| `apps/api/test/transactions-batch.e2e.test.ts` | 11 | 4 simultaneous checklist submits give one set of follow-ups; resubmit overwrites and the response equals stored rows; repeated item keeps the last answer; two simultaneous template edits never mix (4 rounds); template response equals `GET` and ids are kept; name-only edit and 404; two overlapping rosters at once (4 rounds); single create racing a bulk; overlap inside a roster; error order both ways; bulk response equals the list, night shift included |

**Before the fix** (old code, same tests):
- Reproduced:
  - unknown item → 500;
  - void racing a bill → deadlock 500;
  - template edits → deadlock 500;
  - both shift races.
- Not reproduced: the checklist race (corrected in the audit).

## Test results

| Run | Result |
|---|---|
| Purchase, inventory and analytics suites | 86 pass, ×3 |
| `purchase-batch` | 11/11, ×3 |
| Tasks, templates and checklist suites | 51/51 ×2; template subset 26/26 ×3 |
| Workforce, attendance security and batch suites | 118/118, ×3 |
| All affected suites after the final `unnest` change | 195/195, ×2 |
| **Full API suite (`DB_POOL_SIZE=3`)** | Baseline: 477 pass, 5 skip, 9 fail. First run after the changes: 499 / 5 / 9, the same 9 failures. **Final code: 502 pass, 5 skip, 6 fail.** The +22 passes are the new tests. The 6 failures are a subset of the baseline's 9, all in `notifications.e2e`: 4 dispatcher, 1 preferences, 1 low-stock digest. The 3 inbox tests passed on this run, which fits their sensitivity to the clock skew. No failure outside `notifications.e2e` in any run. |
| Shared / web | 18/18, 25/25 |
| API typecheck, lint (`--max-warnings 0`), build | Pass |
| Web typecheck | Pass (no web code changed) |
| Repository lint | The 2 pre-existing errors in `receive-stock-flow.tsx` only. The new test files carry a scoped `no-explicit-any` exception for JSON bodies. |
| **New tests at ≈100 ms latency** | 21 of 22 pass. One fails: **8 simultaneous bills on the same items**, where 2 of 8 exceed the 8.6 s transaction timeout while queuing for locks. On the old code, under the same conditions, **4 of 8 failed** (15.2 s timeout, 18.3 s run). Better, not solved; see the results, Remaining risks. |

## Unresolved issues

1. **Heavy contention on the same items.** Bills for the same items still queue on the stock rows and the purchase-number counter (by design; that is what prevents corruption). At about 100 ms per round trip, 8 at once is beyond the timeout for the last ones. A realistic case for one purchase manager is 1 or 2 at once, which is well inside.
2. **First use of a batch size on a connection costs 1 extra round trip.** Prisma's `createMany` SQL text varies with row count, so it is prepared once per size per connection. The `unnest` statements avoid this; Prisma's own `createMany` calls cannot.
3. **Not changed, recorded:**
   - Concurrent identical purchase submits with the same `Idempotency-Key` (Redis read-then-write).
   - A resubmitted checklist racing a first submit can set `completedAt` to the later time. Same as before.
   - The low-stock digest test failure and the WSL clock skew.

## Rollback

All changes are code. Revert these files and redeploy:
- `inventory.service.ts`, `inventory.repository.ts`;
- `purchase.service.ts`;
- `tasks.service.ts`, `templates.service.ts`;
- `shifts.service.ts`;
- the two new test files.

No data migration or cleanup is needed. Every row written by the new code has the same shape, and the old code reads it.
