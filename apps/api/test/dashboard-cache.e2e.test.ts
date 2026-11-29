// Dashboard serve-stale-while-rebuilding. Calls the service directly so each
// test controls the cache entry and the outlet scope. Isolated database only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { toBusinessDate } from '@bobs-momo/shared';
import { AppModule } from '../src/app.module';
import { RedisService } from '../src/common/redis/redis.service';
import { AnalyticsService } from '../src/modules/analytics/analytics.service';

const prisma = new PrismaClient();
let app: INestApplication;
let svc: AnalyticsService;
let redis: RedisService;
let A = '';
let B = '';

const owner = { sub: 'x', roleKey: 'OWNER', systemRole: 'OWNER', fullAccess: true, grants: {}, employeeId: null, outletIds: [], scope: 'ALL_OUTLETS', av: 0, mustReset: false } as never;
const scopeOf = (ids: string[]) => ({ outletIds: ids, selfEmployeeId: null, allOutlets: false }) as never;
const keyOf = (ids: string[]) =>
  `analytics:dash2:owner:${createHash('sha1').update([...ids].sort().join(',')).digest('hex').slice(0, 12)}:${toBusinessDate()}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Counts calls to the owner build, which is what a rebuild runs. */
function countBuilds(fail = false): { calls: number; restore: () => void } {
  const target = svc as unknown as { ownerDashboard: (...a: unknown[]) => Promise<unknown> };
  const original = target.ownerDashboard.bind(svc);
  const counter = { calls: 0, restore: () => (target.ownerDashboard = original) };
  target.ownerDashboard = async (...a: unknown[]) => {
    counter.calls++;
    if (fail) throw new Error('forced rebuild failure');
    return original(...a);
  };
  return counter;
}

beforeAll(async () => {
  const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = m.createNestApplication();
  await app.init();
  svc = app.get(AnalyticsService);
  redis = app.get(RedisService);
  A = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-SAHEED' } })).id;
  B = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-PATIA' } })).id;
});

afterAll(async () => {
  await redis.del(keyOf([A]), keyOf([B]), keyOf([A, B]));
  await prisma.$disconnect();
  await app?.close();
});

describe('dashboard cache', () => {
  test('a first request builds and stores the dashboard with its build time', async () => {
    await redis.del(keyOf([A]));
    const payload = await svc.dashboard(owner, scopeOf([A]));
    expect(payload['variant']).toBe('owner');
    const entry = await redis.get<{ builtAt: number; payload: unknown }>(keyOf([A]));
    expect(Date.now() - (entry?.builtAt ?? 0)).toBeLessThan(10_000);
    expect(entry?.payload).toEqual(payload);
  });

  test('a stale copy is returned at once and replaced in the background by one rebuild', async () => {
    await redis.set(keyOf([A]), { builtAt: Date.now() - 120_000, payload: { marker: 'stale' } }, 300);
    const counter = countBuilds();
    try {
      const started = Date.now();
      const results = await Promise.all(Array.from({ length: 5 }, () => svc.dashboard(owner, scopeOf([A]))));
      expect(Date.now() - started).toBeLessThan(500);
      expect(results.every((r) => r['marker'] === 'stale')).toBe(true);
      for (let i = 0; i < 50 && (await redis.get<{ payload: Record<string, unknown> }>(keyOf([A])))?.payload['marker']; i++) {
        await wait(100);
      }
      const entry = await redis.get<{ builtAt: number; payload: Record<string, unknown> }>(keyOf([A]));
      expect(entry?.payload['marker']).toBeUndefined();
      expect(entry?.payload['variant']).toBe('owner');
      expect(counter.calls).toBe(1);
    } finally {
      counter.restore();
    }
  });

  test('a copy older than the maximum staleness is rebuilt before answering', async () => {
    await redis.set(keyOf([A]), { builtAt: Date.now() - 400_000, payload: { marker: 'too old' } }, 300);
    const payload = await svc.dashboard(owner, scopeOf([A]));
    expect(payload['marker']).toBeUndefined();
    expect(payload['variant']).toBe('owner');
  });

  test('a failed background rebuild keeps serving the last good copy', async () => {
    await redis.set(keyOf([A]), { builtAt: Date.now() - 120_000, payload: { marker: 'last good' } }, 300);
    const counter = countBuilds(true);
    try {
      expect((await svc.dashboard(owner, scopeOf([A])))['marker']).toBe('last good');
      await wait(300);
      expect((await svc.dashboard(owner, scopeOf([A])))['marker']).toBe('last good');
      expect(counter.calls).toBeGreaterThanOrEqual(1);
    } finally {
      counter.restore();
    }
  });

  test('different outlet sets never share an entry', async () => {
    await redis.del(keyOf([A]), keyOf([B]));
    await redis.set(keyOf([A]), { builtAt: Date.now(), payload: { marker: 'outlet A only' } }, 300);
    const forB = await svc.dashboard(owner, scopeOf([B]));
    expect(forB['marker']).toBeUndefined();
    expect(keyOf([A])).not.toBe(keyOf([B]));
    expect(keyOf([A, B])).toBe(keyOf([B, A]));
  });
});
