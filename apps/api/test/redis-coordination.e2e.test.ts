// Two API instances, one database, one Redis: what a second Railway replica would
// be. Each Nest app has its own RedisService and so its own Redis connection.
// Isolated database and a disposable Redis only (REDIS_URL must be set).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { RedisService } from '../src/common/redis/redis.service';
import { PasswordService } from '../src/modules/auth/password.service';
import { sha256 } from '../src/modules/auth/token.service';

const prisma = new PrismaClient();
const apps: INestApplication[] = [];
const urls: string[] = [];
let userId = '';
const USER = 'e2e.redis.coord';
const PASSWORD = 'saheed-momo-2026';
const hasRedis = Boolean(process.env['REDIS_URL']);

type Res = { status: number; body: Record<string, unknown> | null; cookie: string };

async function login(url: string): Promise<Res> {
  const r = await fetch(`${url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: USER, password: PASSWORD }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown>, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

async function refresh(url: string, cookie: string): Promise<Res> {
  const r = await fetch(`${url}/auth/refresh`, { method: 'POST', headers: { cookie, 'x-refresh-request': '1' } });
  const text = await r.text();
  return { status: r.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

const rawToken = (cookie: string) => decodeURIComponent(cookie.split('=').slice(1).join('='));
const liveTokens = () => prisma.refreshToken.count({ where: { userId, revokedAt: null } });

beforeAll(async () => {
  if (!hasRedis) return;
  for (let i = 0; i < 2; i++) {
    const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = m.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
    await app.listen(0);
    apps.push(app);
    urls.push(`${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1'));
  }
  await prisma.user.deleteMany({ where: { username: USER } });
  const hash = await apps[0]!.get(PasswordService).hash(PASSWORD);
  userId = (await prisma.user.create({ data: { username: USER, passwordHash: hash, roleKey: 'STORE_MANAGER', mustReset: false } })).id;
});

afterAll(async () => {
  if (userId) {
    await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: userId }, { entityId: userId }] } });
    await prisma.refreshToken.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { username: USER } });
  }
  await prisma.$disconnect();
  for (const a of apps) await a.close();
});

describe.skipIf(!hasRedis)('two API instances sharing Redis', () => {
  test('the instances hold separate Redis connections', () => {
    const [a, b] = apps.map((x) => x.get(RedisService));
    expect(a).not.toBe(b);
    expect(a!.status).toBe('ready');
    expect(b!.status).toBe('ready');
  });

  test('two tabs refreshing the same token on different instances both stay signed in', async () => {
    const s = await login(urls[0]!);
    expect(s.status).toBe(200);
    const [r1, r2] = await Promise.all([refresh(urls[0]!, s.cookie), refresh(urls[1]!, s.cookie)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    // The loser was handed the winner's pair through Redis, not a second rotation.
    expect(r1.cookie).toBe(r2.cookie);
    expect(r1.body?.['accessToken']).toBe(r2.body?.['accessToken']);
    // The family is intact: the new token refreshes on either instance.
    expect((await refresh(urls[1]!, r1.cookie)).status).toBe(200);
    expect(await liveTokens()).toBeGreaterThan(0);
  });

  test('reuse after the replay window is still detected and revokes the family, across instances', async () => {
    const s = await login(urls[0]!);
    const next = await refresh(urls[0]!, s.cookie);
    expect(next.status).toBe(200);
    // End the 5 s grace window now instead of waiting for it.
    await apps[0]!.get(RedisService).del(`auth:rot:${sha256(rawToken(s.cookie))}`);
    const stolen = await refresh(urls[1]!, s.cookie);
    expect(stolen.status).toBe(401);
    expect((stolen.body?.['error'] as { code?: string } | undefined)?.code).toBe('AUTH_TOKEN_REUSED');
    // The legitimate holder's newer token died with the family.
    expect((await refresh(urls[0]!, next.cookie)).status).toBe(401);
  });

  test('a dashboard cached by one instance is served by the other', async () => {
    const key = 'analytics:dash2:test:coord:2041-01-01';
    await apps[0]!.get(RedisService).set(key, { builtAt: Date.now(), payload: { marker: 'a' } }, 60);
    expect(await apps[1]!.get(RedisService).get(key)).toMatchObject({ payload: { marker: 'a' } });
    await apps[1]!.get(RedisService).del(key);
  });
});
