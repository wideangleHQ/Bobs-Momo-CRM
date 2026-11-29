// The Redis connection: configuration, lifecycle, failure handling, namespaces and
// coordination between independent clients (one per API process in production).
// Needs a disposable local Redis, never Upstash:
//   REDIS_TEST_URL=redis://127.0.0.1:63790 bun test test/redis.test.ts
// Optional: REDIS_AUTH_TEST_URL, a Redis with requirepass, for the wrong-password test,
// and REDIS_TLS_TEST_URL (rediss://, CA via NODE_EXTRA_CA_CERTS) for the TLS test
// (the URL's own password must be correct; the test swaps in a wrong one).
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { redisConfig, type RedisConfig } from '../src/config/env';
import { RedisService, reconnectDelay } from '../src/common/redis/redis.service';
import { IdempotencyService } from '../src/common/idempotency/idempotency.service';
import { HealthController } from '../src/modules/health/health.controller';

const URL_ = process.env['REDIS_TEST_URL'] ?? 'redis://127.0.0.1:63790';
const AUTH_URL = process.env['REDIS_AUTH_TEST_URL'];
const TLS_URL = process.env['REDIS_TLS_TEST_URL'];
// A port nothing listens on.
const DEAD_URL = 'redis://127.0.0.1:1';

const base = { NODE_ENV: 'test' as const, REDIS_URL: undefined, REDIS_REQUIRED: undefined, REDIS_KEY_PREFIX: '' };
const cfg = (over: Partial<RedisConfig> & { url: string | null }): RedisConfig => ({
  required: false,
  keyPrefix: '',
  tls: false,
  target: 'test',
  ...over,
});

const raw = new Redis(URL_, { lazyConnect: true });
const started: RedisService[] = [];
async function start(c: RedisConfig): Promise<RedisService> {
  const s = new RedisService(c);
  started.push(s);
  await s.onModuleInit();
  return s;
}
const ns = () => `t${randomUUID().slice(0, 8)}:`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await sleep(50);
  }
  return false;
}

afterEach(async () => {
  while (started.length) await started.pop()!.onModuleDestroy();
});
afterAll(async () => {
  raw.disconnect();
});

describe('configuration', () => {
  test('production requires a URL, local does not', () => {
    expect(() => redisConfig({ ...base, NODE_ENV: 'production' })).toThrow('REDIS_URL is not set');
    expect(redisConfig(base)).toMatchObject({ url: null, required: false });
    expect(() => redisConfig({ ...base, REDIS_REQUIRED: 'true' })).toThrow('REDIS_REQUIRED is true');
  });

  test('rejects anything that is not redis:// or rediss://', () => {
    expect(() => redisConfig({ ...base, REDIS_URL: 'not a url' })).toThrow('not a valid URL');
    expect(() => redisConfig({ ...base, REDIS_URL: 'https://example.upstash.io' })).toThrow('must start with redis://');
  });

  test('production refuses plain redis:// to a remote host, accepts rediss://', () => {
    const prod = { ...base, NODE_ENV: 'production' as const };
    expect(() => redisConfig({ ...prod, REDIS_URL: 'redis://default:pw@eu1.upstash.io:6379' })).toThrow('rediss://');
    const ok = redisConfig({ ...prod, REDIS_URL: 'rediss://default:s3cret@eu1.upstash.io:6379', REDIS_KEY_PREFIX: 'bobs-momo:prod' });
    expect(ok).toMatchObject({ required: true, tls: true, keyPrefix: 'bobs-momo:prod:', target: 'eu1.upstash.io:6379' });
  });

  test('never puts the password in an error or in the loggable target', () => {
    const secret = 'Sup3rSecretPw';
    const c = redisConfig({ ...base, REDIS_URL: `rediss://default:${secret}@x.upstash.io:6379` });
    expect(JSON.stringify(c.target)).not.toContain(secret);
    let msg = '';
    try {
      redisConfig({ ...base, NODE_ENV: 'production', REDIS_URL: `redis://default:${secret}@x.upstash.io:6379` });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toBe('');
    expect(msg).not.toContain(secret);
  });

  test('the production namespace is refused outside production and vice versa', () => {
    expect(() => redisConfig({ ...base, REDIS_URL: URL_, REDIS_KEY_PREFIX: 'bobs-momo:prod' })).toThrow('production namespace');
    expect(() =>
      redisConfig({ ...base, NODE_ENV: 'production', REDIS_URL: 'rediss://h:6379', REDIS_KEY_PREFIX: 'bobs-momo:local' }),
    ).toThrow('local namespace');
    expect(redisConfig({ ...base, REDIS_URL: URL_, REDIS_KEY_PREFIX: 'bobs-momo:local:' }).keyPrefix).toBe('bobs-momo:local:');
  });

  test('backoff doubles from 1 s and stops at 30 s', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(reconnectDelay)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe('connection lifecycle', () => {
  test('connects, answers PING and reports ready', async () => {
    const s = await start(cfg({ url: URL_, required: true }));
    expect(s.status).toBe('ready');
    expect(await s.ping()).toBe(true);
  });

  test('required and unreachable: startup fails with a clear message and stops retrying', async () => {
    const t = Date.now();
    const s = new RedisService(cfg({ url: DEAD_URL, required: true, target: '127.0.0.1:1' }));
    let msg = '';
    try {
      await s.onModuleInit();
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('Redis is required but 127.0.0.1:1 is unreachable');
    expect(Date.now() - t).toBeLessThan(12_000);
    await sleep(1500);
    expect(s.status).not.toBe('ready');
    expect(['closed', 'reconnecting']).toContain(s.status);
  });

  test('not required and unreachable: starts, misses fast, keeps no local copy', async () => {
    const s = await start(cfg({ url: DEAD_URL }));
    expect(await s.ping()).toBe(false);
    await s.set('k', 1, 60);
    const t = Date.now();
    expect(await s.get('k')).toBeNull();
    expect(Date.now() - t).toBeLessThan(500);
    expect(await s.incr('n', 60)).toBe(0);
  });

  test.skipIf(!AUTH_URL)('wrong password: startup fails and says authentication, never the password', async () => {
    const wrong = new URL(AUTH_URL!);
    wrong.password = 'definitely-wrong-pw';
    const s = new RedisService(cfg({ url: wrong.toString(), required: true, target: wrong.host }));
    let msg = '';
    try {
      await s.onModuleInit();
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('authentication failed');
    expect(msg).not.toContain('definitely-wrong-pw');
  });

  // A local TLS Redis whose CA is trusted through NODE_EXTRA_CA_CERTS: the same
  // rediss:// path, with certificate verification on, that Upstash uses.
  test.skipIf(!TLS_URL)('rediss:// connects over TLS with the certificate verified', async () => {
    const c = redisConfig({ ...base, REDIS_URL: TLS_URL });
    expect(c.tls).toBe(true);
    const s = await start(c);
    expect(s.status).toBe('ready');
    expect(await s.ping()).toBe(true);
  });

  test('reconnects after the server drops the connection', async () => {
    const s = await start(cfg({ url: URL_, keyPrefix: ns() }));
    await s.set('alive', 1, 60);
    const killed = await raw.client('KILL', 'USER', 'default', 'SKIPME', 'yes').catch(() => 0);
    expect(Number(killed)).toBeGreaterThan(0);
    // ioredis notices on the next read; until then a command may fail.
    expect(await until(async () => s.status !== 'ready', 2000)).toBe(true);
    expect(await until(async () => (await s.ping()) === true, 5000)).toBe(true);
    expect(await s.get<number>('alive')).toBe(1);
  });

  test('shutdown closes the connection', async () => {
    const s = new RedisService(cfg({ url: URL_ }));
    await s.onModuleInit();
    const names = async () => String(await raw.client('LIST')).split('\n').filter((l) => l.includes('name=bobs-momo-api')).length;
    const before = await names();
    await s.onModuleDestroy();
    expect(s.status).toBe('closed');
    expect(await until(async () => (await names()) === before - 1, 2000)).toBe(true);
  });
});

describe('cache operations', () => {
  test('hit, miss, delete and TTL expiry', async () => {
    const s = await start(cfg({ url: URL_, keyPrefix: ns() }));
    expect(await s.get('missing')).toBeNull();
    await s.set('obj', { a: 1 }, 60);
    expect(await s.get<{ a: number }>('obj')).toEqual({ a: 1 });
    await s.del('obj');
    expect(await s.get('obj')).toBeNull();
    await s.set('short', 'x', 1);
    await sleep(1200);
    expect(await s.get('short')).toBeNull();
  });

  test('namespaces never see each other, and the prefix is on the server key', async () => {
    const [p1, p2] = [ns(), ns()];
    const a = await start(cfg({ url: URL_, keyPrefix: p1 }));
    const b = await start(cfg({ url: URL_, keyPrefix: p2 }));
    await a.set('same', 'from-a', 60);
    await b.set('same', 'from-b', 60);
    expect(await a.get<string>('same')).toBe('from-a');
    expect(await b.get<string>('same')).toBe('from-b');
    expect(await raw.get(`${p1}same`)).toBe('"from-a"');
    await a.del('same');
    expect(await b.get<string>('same')).toBe('from-b');
  });

  test('incr is atomic under concurrency and always has an expiry', async () => {
    const p = ns();
    const s = await start(cfg({ url: URL_, keyPrefix: p }));
    const counts = await Promise.all(Array.from({ length: 50 }, () => s.incr('ctr', 60)));
    expect(counts.sort((x, y) => x - y)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    const ttl = await raw.ttl(`${p}ctr`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });
});

describe('coordination between two API processes (independent clients)', () => {
  test('an idempotent write stored by one process is replayed by the other', async () => {
    const p = ns();
    const a = new IdempotencyService(await start(cfg({ url: URL_, keyPrefix: p })));
    const b = new IdempotencyService(await start(cfg({ url: URL_, keyPrefix: p })));
    const key = randomUUID();
    const first = await a.replay<{ id: string }>(key, 'user-1', 'POST /x', { qty: 2 });
    expect(first.hit).toBeNull();
    await first.commit({ id: 'row-1' });
    const second = await b.replay<{ id: string }>(key, 'user-1', 'POST /x', { qty: 2 });
    expect(second.hit).toEqual({ id: 'row-1' });
    // Same key, different body: a conflict on the other process too.
    const conflict = await b.replay(key, 'user-1', 'POST /x', { qty: 3 }).then(
      () => '',
      (e: Error) => e.message,
    );
    expect(conflict).toContain('different body');
    // Another user's identical key is not theirs to replay.
    expect((await b.replay(key, 'user-2', 'POST /x', { qty: 2 })).hit).toBeNull();
  });

  test('an access-cache invalidation on one process is seen by the other at once', async () => {
    const p = ns();
    const a = await start(cfg({ url: URL_, keyPrefix: p }));
    const b = await start(cfg({ url: URL_, keyPrefix: p }));
    await b.set('access:ctx:u1', { version: 1 }, 60);
    expect(await a.get<{ version: number }>('access:ctx:u1')).toEqual({ version: 1 });
    await a.del('access:ctx:u1');
    expect(await b.get('access:ctx:u1')).toBeNull();
  });

  test('a limiter counts across processes', async () => {
    const p = ns();
    const a = await start(cfg({ url: URL_, keyPrefix: p }));
    const b = await start(cfg({ url: URL_, keyPrefix: p }));
    await Promise.all([a.incr('auth:ipfail:1.2.3.4', 900), b.incr('auth:ipfail:1.2.3.4', 900), a.incr('auth:ipfail:1.2.3.4', 900)]);
    expect(await b.get<number>('auth:ipfail:1.2.3.4')).toBe(3);
  });
});

describe('readiness', () => {
  const probe = async (dbUp: boolean, redis: RedisService) => {
    let code = 200;
    const res = { status: (c: number) => ((code = c), res) };
    const prisma = { ping: async () => dbUp };
    const body = await new HealthController(prisma as never, redis).readyz(res as never);
    return { code, body };
  };

  test('required Redis down: 503, body shape unchanged', async () => {
    // Lost after startup: constructed but never connected.
    const s = new RedisService(cfg({ url: DEAD_URL, required: true }));
    started.push(s);
    const r = await probe(true, s);
    expect(r.code).toBe(503);
    expect(r.body).toMatchObject({ status: 'degraded', db: 'up', redis: 'down' });
  });

  test('optional Redis down: still ready', async () => {
    const r = await probe(true, await start(cfg({ url: DEAD_URL })));
    expect(r.code).toBe(200);
    expect(r.body).toMatchObject({ status: 'ok', redis: 'down' });
  });

  test('database down: 503 whatever Redis does', async () => {
    const r = await probe(false, await start(cfg({ url: URL_, required: true })));
    expect(r.code).toBe(503);
    expect(r.body).toMatchObject({ db: 'down', redis: 'up' });
  });

  test('everything up: 200 ok', async () => {
    const r = await probe(true, await start(cfg({ url: URL_, required: true })));
    expect(r).toMatchObject({ code: 200, body: { status: 'ok', db: 'up', redis: 'up' } });
  });
});
