// Session refresh after the Phase 2 change: one atomic rotation statement and
// the profile in the response. Isolated database only, like every e2e suite.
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
let app: INestApplication;
let url = '';
let userId = '';
const USER = 'e2e.refresh.user';
const PASSWORD = 'saheed-momo-2026';

type Res = { status: number; body: Record<string, unknown> | null; cookie: string };

async function login(): Promise<Res> {
  const r = await fetch(`${url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: USER, password: PASSWORD }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown>, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

async function refresh(cookie: string): Promise<Res> {
  const r = await fetch(`${url}/auth/refresh`, { method: 'POST', headers: { cookie, 'x-refresh-request': '1' } });
  const text = await r.text();
  return { status: r.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

const rawToken = (cookie: string) => decodeURIComponent(cookie.split('=').slice(1).join('='));

beforeAll(async () => {
  const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = m.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  await app.listen(0);
  url = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');
  await prisma.user.deleteMany({ where: { username: USER } });
  const hash = await app.get(PasswordService).hash(PASSWORD);
  userId = (await prisma.user.create({ data: { username: USER, passwordHash: hash, roleKey: 'STORE_MANAGER', mustReset: false } })).id;
});

afterAll(async () => {
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: userId }, { entityId: userId }] } });
  await prisma.user.deleteMany({ where: { username: USER } });
  await prisma.$disconnect();
  await app?.close();
});

describe('POST /auth/refresh', () => {
  test('returns a new token and the same profile /auth/me gives, without secrets', async () => {
    const s = await login();
    const r = await refresh(s.cookie);
    expect(r.status).toBe(200);
    expect(typeof r.body?.['accessToken']).toBe('string');
    expect(r.body).not.toHaveProperty('refreshToken');
    const user = r.body?.['user'] as Record<string, unknown>;
    expect(user['username']).toBe(USER);
    expect(Object.keys(user['permissions'] as object)).toContain('sales.entry.read');
    const text = JSON.stringify(r.body);
    expect(text).not.toContain('passwordHash');
    expect(text).not.toContain('$argon2');

    const me = await fetch(`${url}/auth/me`, { headers: { authorization: `Bearer ${r.body?.['accessToken'] as string}` } });
    expect(await me.json()).toEqual(user);
  });

  test('rotation revokes the presented token and writes the successor with correct UTC dates', async () => {
    const s = await login();
    const before = Date.now();
    const r = await refresh(s.cookie);
    expect(r.status).toBe(200);
    const old = await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: sha256(rawToken(s.cookie)) } });
    const next = await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: sha256(rawToken(r.cookie)) } });
    expect(old.revokedAt).not.toBeNull();
    expect(next.revokedAt).toBeNull();
    expect(next.familyId).toBe(old.familyId);
    expect(next.userId).toBe(userId);
    // Written as UTC: within a minute of the request, not shifted by a time zone.
    expect(Math.abs(next.createdAt.getTime() - before)).toBeLessThan(60_000);
    expect(Math.abs((old.revokedAt as Date).getTime() - before)).toBeLessThan(60_000);
    const ttlDays = (next.expiresAt.getTime() - next.createdAt.getTime()) / 86_400_000;
    expect(ttlDays).toBeGreaterThan(29.9);
    expect(ttlDays).toBeLessThan(30.1);
  });

  test('simultaneous refreshes with one token create exactly one successor and all succeed', async () => {
    const s = await login();
    const family = (await prisma.refreshToken.findUniqueOrThrow({ where: { tokenHash: sha256(rawToken(s.cookie)) } })).familyId;
    const results = await Promise.all(Array.from({ length: 5 }, () => refresh(s.cookie)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(new Set(results.map((r) => r.body?.['accessToken'])).size).toBe(1);
    expect(await prisma.refreshToken.count({ where: { familyId: family } })).toBe(2);
    expect(await prisma.refreshToken.count({ where: { familyId: family, revokedAt: null } })).toBe(1);
  });

  test('a rotated token presented after the replay window is reuse: the family is revoked', async () => {
    const s = await login();
    const r = await refresh(s.cookie);
    expect(r.status).toBe(200);
    await app.get(RedisService).del(`auth:rot:${sha256(rawToken(s.cookie))}`);
    const again = await refresh(s.cookie);
    expect(again.status).toBe(401);
    expect((again.body?.['error'] as { code: string }).code).toBe('AUTH_TOKEN_REUSED');
    expect((await refresh(r.cookie)).status).toBe(401);
  });

  test('a disabled account cannot refresh', async () => {
    const s = await login();
    await prisma.user.update({ where: { id: userId }, data: { status: 'DISABLED' } });
    try {
      expect((await refresh(s.cookie)).status).toBe(403);
    } finally {
      await prisma.user.update({ where: { id: userId }, data: { status: 'ACTIVE' } });
    }
  });
});
