# Phase 3 performance results

Bob's Momo CRM, 29 November 2026. Detail: [audit](PHASE_3_TRANSACTION_AUDIT.md),
[implementation log](PHASE_3_IMPLEMENTATION_LOG.md).

## How it was measured

- **Environment:** isolated PostgreSQL 16 test database, ≈100 ms injected round trip
  (`tc netem` 50 ms each way), `DB_POOL_SIZE=3`, built API, every statement logged.
- **Script:** the same scenario script before and after (session scratchpad `bench3.ts`).
  - Each scenario ran 3 times; the tables show the **median**.
  - **Transaction:** the sum of statement times from `BEGIN` to `COMMIT`.
  - **Busy connections:** peak non-idle sessions in `pg_stat_activity`.
- **Not production numbers.** Absolute times scale with the real round trip. Statement
  counts carry over directly.

## Before and after

| Scenario | Request (before → after) | Statements | Transaction | Busy conns |
|---|---|---|---|---|
| Purchase create, 1 line | 1,669 → **1,780 ms** | 15 → 15 | 1,327 → 1,441 ms | 1 → 1 |
| Purchase create, 6 lines | 4,170 → **1,865 ms** | 40 → 15 | 3,866 → 1,426 ms | 1 → 1 to 2 |
| Purchase create, 12 lines | 7,393 → **1,670 ms** | 71 → 15 | 6,905 → 1,430 ms | 1 to 2 → 1 |
| Purchase void, 6 lines | 3,648 → **1,053 ms** | 35 → 8 | 3,459 → 821 ms | 1 → 1 |
| Purchase void, 12 lines | 6,762 → **842 ms** | 65 → 8 | 6,494 → 714 ms | 1 → 1 |
| Checklist, 8 items (2 failures) | 2,197 → **1,662 ms** | 21 → 12 | 1,832 → 1,425 ms | 1 → 1 |
| Checklist, 60 items (10 failures) | 10,150 → **1,353 ms** | 97 → 11 | 9,558 → 1,123 ms | 1 → 1 |
| Template update, 8 items | 1,575 → **1,233 ms** | 14 → 7 | 1,224 → 1,217 ms | 1 → 1 |
| Template update, 60 items | 6,796 → **733 ms** | 65 → 7 | 6,505 → 714 ms | 1 → 1 |
| Shift create, single | 832 → **536 ms** | 7 → 5 | 407 → 522 ms | 1 → 1 |
| Shift bulk, 4 shifts | 1,873 → **621 ms** | 18 → 5 | 1,829 → 509 ms | 1 → 1 |
| Shift bulk, 40 shifts | 16,808 → **535 ms** | 162 → 5 | 16,465 → 512 ms | 1 to 2 → 1 |

Every request in every run succeeded, before and after.

### Reading the table

- **Size no longer matters.** Every workflow now costs the same number of statements whatever
  the bill, checklist, template or roster size. The largest cases improved 4× (12-line
  purchase) to 31× (40-shift roster).
- **Small cases barely move, or get slightly worse:**
  - The 1-line purchase is unchanged at 15 statements. Its transaction is about 100 ms
    longer, because the number and stock steps now always run as a batch; that is 1 to 2
    extra round trips at this size.
  - The single shift's transaction is longer because it is now a real transaction: it takes
    the lock that closes the double-booking race.
  - These are the deliberate costs of the integrity fixes.
- **Spread between runs is cold statement preparation.** A statement whose SQL text the
  connection has not seen costs about 1 extra round trip. Prisma's `createMany` text changes
  with row count; the hand-written statements use `unnest(array)` so their text is fixed. The
  warm third runs show the floor: purchase create 1,114 to 1,119 ms, template update 711 to
  713 ms, checklist 813 ms.
- **No extra connection pressure.** Peak busy connections stayed at 1 to 2 per request. The
  only new parallelism is the independent reads before a transaction (purchase: 5, checklist:
  2), bounded by the pool. `db-connections.e2e` (pool 3) still passes with a peak of 4
  including the lock client.

### Round trips removed

| Workflow (largest case) | Statements before → after | Removed |
|---|---|---|
| Purchase create, 12 lines | 71 → 15 | 79 % |
| Purchase void, 12 lines | 65 → 8 | 88 % |
| Checklist, 60 items | 97 → 11 | 89 % |
| Template update, 60 items | 65 → 7 | 89 % |
| Shift bulk, 40 shifts | 162 → 5 | 97 % |

### Transaction time removed (largest case)

| Workflow | Before → after | Change |
|---|---|---|
| Purchase create, 12 lines | 6,905 → 1,430 ms | −79 % |
| Purchase void, 12 lines | 6,494 → 714 ms | −89 % |
| Checklist, 60 items | 9,558 → 1,123 ms | −88 % |
| Template update, 60 items | 6,505 → 714 ms | −89 % |
| Shift bulk, 40 shifts | 16,465 → 512 ms | −97 % |

## Concurrent requests

### Contention benchmark

N bills at once, each with the same 4 items, half of them in reverse order. API pool 3.

| N | Before | After |
|---|---|---|
| 2 | 4,601 ms, 2/2 saved | **3,114 ms**, 2/2 saved |
| 4 | 5,536 ms, 4/4 saved | **4,790 ms**, 4/4 saved |
| 8 | 8,908 ms, 8/8 saved | 8,853 ms, 8/8 saved |

With 8 bills, the pool of 3 caps how many transactions are open at once. The rest wait for a
connection, and that wait does not count against the transaction timeout. Total time is
then set by queueing on the shared rows, not by transaction length.

### Same 8 bills inside one test process (larger pool, all transactions open at once)

| | Old code | New code |
|---|---|---|
| Result at ≈100 ms | **4 of 8 failed**: transaction timeout 15.2 s exceeded; run 18.3 s | **2 of 8 failed**: timeout 8.6 s exceeded; run 9.9 s |

In both versions, the failing bills rolled back cleanly and the stock still equalled the
ledger. At local latency, all 8 save every time (3 of 3 runs).

### Concurrency results (new tests; old code shown where it was run)

| Case | Old code | New code |
|---|---|---|
| Void racing a new bill on the same items | Deadlock, **500** | Both succeed; stock correct |
| 8 bills, same items in opposite orders (local) | Passed this time; deadlock-prone by construction | All save, ×3 runs |
| Three voids of one bill at once | One 200, two 409 | One 200, two 409 |
| Conflict after stock moved (request fulfilled twice) | One 201, one 409 | One 201, one 409; loser's stock rolled back |
| Four checklist submits at once | One set of follow-ups | One set of follow-ups |
| Two template edits at once | Deadlock, **500** | One editor's list, 4 of 4 rounds |
| Two overlapping shift rosters at once | **Both stored** (double booking) | One lands, one `SHIFT_OVERLAP`, 4 of 4 rounds |
| Single shift racing a bulk roster | **Both stored** | Exactly one lands |

## Regression

| Suite | Baseline | After (final code) |
|---|---|---|
| API | 477 pass, 5 skip, 9 fail | **502 pass**, 5 skip, 6 fail |
| Shared / web | 18/18, 25/25 | 18/18, 25/25 |
| Typecheck, lint, build | Pass (repo lint: 2 pre-existing errors) | Pass (same 2) |

All failures, before and after, are in `notifications.e2e`. The after-run's 6 are a subset of
the baseline's 9. Causes:
- the test machine's clock is 131 s behind;
- one pre-existing low-stock digest failure.

## Remaining risks

1. **Many simultaneous bills for the same items at high latency.** They must queue (that
   is what keeps stock correct). At about 100 ms per round trip, 8 at once can exceed the
   timeout for the last in line. The new code is better than the old (2 of 8 failures against
   4 of 8). A purchase manager entering 1 or 2 bills at a time is well inside the limit.
2. **Production round trip is still unmeasured** (INF-001 from Phase 2). Every number here
   scales with it.
3. **Prisma `createMany` re-prepares per row count**, costing 1 extra round trip the first
   time a size meets a connection.

## Rollback

Revert the six service and repository files and the two test files listed in the
implementation log, then redeploy. There is no schema change, no data change and no
configuration change.
