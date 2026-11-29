// Scripts change accounts directly in the database, outside the API's cache
// invalidation. This drops the API's cached access context for those accounts
// so the change applies on their next request. Without Redis (single-process
// local fallback) there is nothing shared to clear and the API's 60 second
// cache lifetime bounds the delay.
import Redis from 'ioredis';

export async function forgetCachedAccess(userIds: string[]): Promise<void> {
  const url = process.env['REDIS_URL'];
  if (!url || userIds.length === 0) return;
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    await redis.del(...userIds.map((id) => `access:ctx:${id}`));
  } catch {
    console.warn('Could not clear the API access cache; the change applies within 60 seconds.');
  } finally {
    redis.disconnect();
  }
}
