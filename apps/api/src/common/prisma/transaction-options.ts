/**
 * Limits for interactive transactions whose length depends on the request
 * (one block of statements per purchase line, checklist result, template item
 * or shift). Prisma's defaults are 2 s to get a connection and 5 s for the
 * whole transaction; at ~100 ms per round trip to the Supabase pooler a
 * six-line purchase (about 40 statements) already passes 5 s and is closed
 * mid-write ("Transaction already closed" / "Transaction not found").
 *
 * Not a blanket increase: the timeout is sized to the work, at about three
 * round trips' budget per expected statement, and capped. Fixed-size
 * transactions keep Prisma's defaults. Shortening these transactions by
 * batching the per-line work is the real fix and is tracked as Phase 3.
 */
const BASE_MS = 5_000;
const PER_STATEMENT_MS = 300;
const MAX_TIMEOUT_MS = 60_000;

export function sizedTxOptions(expectedStatements: number): { maxWait: number; timeout: number } {
  const timeout = Math.min(MAX_TIMEOUT_MS, BASE_MS + Math.max(0, expectedStatements) * PER_STATEMENT_MS);
  return { maxWait: 10_000, timeout };
}
