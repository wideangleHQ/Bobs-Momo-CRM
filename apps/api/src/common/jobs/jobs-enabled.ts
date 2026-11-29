/**
 * Whether this process runs the scheduled jobs (outbox dispatch, overdue and
 * recurring tasks, low-stock digest).
 *
 * JOBS_ENABLED=true or false always wins. When it is not set, jobs run only
 * where NODE_ENV is production or staging: the Railway image sets
 * NODE_ENV=production, so deployed behaviour is unchanged, while a developer
 * laptop no longer runs the crons by default. That matters because a local API
 * pointed at the shared Supabase database would otherwise do production's job
 * work and take connections from production's 15-client pool. The advisory
 * locks still stop two processes running the same job at once either way.
 *
 * Read straight off process.env rather than through env(), because a value
 * that only the test harness and a one-off Railway replica ever set does not
 * belong in the boot schema every other environment has to satisfy.
 */
export function jobsEnabled(): boolean {
  const explicit = process.env['JOBS_ENABLED'];
  if (explicit === 'true') return true;
  if (explicit === 'false') return false;
  const nodeEnv = process.env['NODE_ENV'] ?? 'development';
  return nodeEnv === 'production' || nodeEnv === 'staging';
}
