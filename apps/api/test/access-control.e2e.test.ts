// Dashboard access control (Amendment 1.3) through the real API: positions,
// overrides, module outlet access, Owner/Admin protection, and changes taking
// effect on the next request. Isolated database only, like every e2e suite.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { OutletCacheService } from '../src/common/outlets/outlet-cache.service';
import { PasswordService } from '../src/modules/auth/password.service';

const prisma = new PrismaClient();
let app: INestApplication;
let url: string;

const PASSWORD = 'saheed-momo-2026';
const NEW_PASSWORD = 'kite-momo-river-77';
const TEMP = 'password1234';
const ADMIN = 'e2e.ac.admin';
const USER = 'e2e.ac.user';
const OTHER = 'e2e.ac.other';
const P_SALES = 'E2E AC Sales Desk';
const P_STOCK = 'E2E AC Stock Keeper';
const P_SPARE = 'E2E AC Spare';
const OUTLET_C = 'BM-E2EAC-C';
const OUTLET_D = 'BM-E2EAC-D';

let A = ''; // BM-SAHEED
let B = ''; // BM-PATIA
let ownerId = '';
let adminId = '';
let userId = '';
let tokOwner = '';
let tokAdmin = '';
let tokUser = '';
let cookieUser = '';
let pSales = '';
let pStock = '';
let ownerBackup: { passwordHash: string; mustReset: boolean; status: 'ACTIVE' | 'SUSPENDED' | 'DISABLED'; failedLogins: number } | null = null;

type Res = { status: number; text: string; body: Record<string, unknown> | null; setCookie: string | null };

async function call(method: string, path: string, body?: unknown, token = tokAdmin, cookie?: string): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (cookie) {
    headers['cookie'] = cookie;
    headers['x-refresh-request'] = '1';
  }
  const res = await fetch(`${url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, body: text ? (JSON.parse(text) as Record<string, unknown>) : null, setCookie: res.headers.get('set-cookie') };
}

const code = (r: Res) => (r.body?.['error'] as { code?: string } | undefined)?.code;

async function login(identifier: string, password: string) {
  const r = await call('POST', '/auth/login', { identifier, password }, '');
  return { ...r, token: (r.body?.['accessToken'] as string) ?? '', cookie: r.setCookie?.split(';')[0] ?? '' };
}

async function refresh(cookie: string) {
  const r = await call('POST', '/auth/refresh', undefined, '', cookie);
  return { ...r, token: (r.body?.['accessToken'] as string) ?? '', cookie: r.setCookie?.split(';')[0] ?? cookie };
}

/** Refreshes the test user's session, keeping the rotated cookie. */
async function renewUser(): Promise<number> {
  const r = await refresh(cookieUser);
  if (r.status === 200) {
    tokUser = r.token;
    cookieUser = r.cookie;
  }
  return r.status;
}

async function versionOf(id: string): Promise<number> {
  return (await prisma.user.findUniqueOrThrow({ where: { id } })).accessVersion;
}

async function cleanup() {
  const users = await prisma.user.findMany({ where: { username: { in: [ADMIN, USER, OTHER] } }, select: { id: true } });
  const ids = users.map((u) => u.id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  const positions = await prisma.position.findMany({ where: { name: { startsWith: 'E2E AC' } }, select: { id: true } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: positions.map((p) => p.id) } } });
  await prisma.position.deleteMany({ where: { name: { startsWith: 'E2E AC' } } });
  await prisma.outlet.deleteMany({ where: { code: { in: [OUTLET_C, OUTLET_D] } } });
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  await app.listen(0);
  url = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');
  await cleanup();
  await app.get(OutletCacheService).invalidate();

  A = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-SAHEED' } })).id;
  B = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-PATIA' } })).id;
  const hash = await app.get(PasswordService).hash(PASSWORD);

  // The one protected Owner already exists (the migration or the seed marks
  // it). Its credentials are borrowed for the test and restored afterwards.
  const owner = await prisma.user.findFirstOrThrow({ where: { systemRole: 'OWNER' } });
  ownerId = owner.id;
  ownerBackup = { passwordHash: owner.passwordHash, mustReset: owner.mustReset, status: owner.status, failedLogins: owner.failedLogins };
  await prisma.user.update({ where: { id: ownerId }, data: { passwordHash: hash, mustReset: false, status: 'ACTIVE', failedLogins: 0, lockedUntil: null } });

  adminId = (
    await prisma.user.create({ data: { username: ADMIN, passwordHash: hash, systemRole: 'ADMIN', accessManaged: true, mustReset: false } })
  ).id;
  tokOwner = (await login(owner.username, PASSWORD)).token;
  tokAdmin = (await login(ADMIN, PASSWORD)).token;
  expect(tokOwner).not.toBe('');
  expect(tokAdmin).not.toBe('');
});

afterAll(async () => {
  await cleanup();
  if (ownerBackup) await prisma.user.update({ where: { id: ownerId }, data: { ...ownerBackup, accessVersion: { increment: 1 } } });
  await app?.get(OutletCacheService).invalidate();
  await prisma.$disconnect();
  await app?.close();
});

describe('positions', () => {
  test('Admin creates positions; names are unique ignoring case; only grantable keys are accepted', async () => {
    const a = await call('POST', '/admin/positions', { name: P_SALES });
    expect(a.status).toBe(201);
    pSales = a.body?.['id'] as string;
    expect((await call('POST', '/admin/positions', { name: P_SALES.toUpperCase() })).status).toBe(409);

    const ok = await call('PUT', `/admin/positions/${pSales}/permissions`, {
      keys: ['sales.entry.read', 'sales.entry.create'],
      version: a.body?.['version'] as number,
    });
    expect(ok.status).toBe(200);
    expect(ok.body?.['permissions']).toEqual(['sales.entry.create', 'sales.entry.read']);

    const bad = await call('PUT', `/admin/positions/${pSales}/permissions`, {
      keys: ['admin.user.create'],
      version: ok.body?.['version'] as number,
    });
    expect(bad.status).toBe(400);

    const b = await call('POST', '/admin/positions', { name: P_STOCK });
    pStock = b.body?.['id'] as string;
    expect(
      (await call('PUT', `/admin/positions/${pStock}/permissions`, {
        keys: ['inventory.stock.read', 'inventory.item.read', 'sales.entry.read'],
        version: b.body?.['version'] as number,
      })).status,
    ).toBe(200);
  });

  test('a stale position version is a conflict', async () => {
    const r = await call('PATCH', `/admin/positions/${pSales}`, { name: P_SALES, version: 999 });
    expect(r.status).toBe(409);
  });
});

describe('a user with two positions and different outlets per module', () => {
  test('creation validates positions, outlets and modules, and writes nothing on failure', async () => {
    const badOutlet = await call('POST', '/admin/users', {
      username: USER,
      temporaryPassword: TEMP,
      access: { positionIds: [pSales], outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: ['00000000-0000-4000-8000-000000000000'] }] },
    });
    expect(badOutlet.status).toBe(400);
    const nothing = await call('POST', '/admin/users', { username: USER, temporaryPassword: TEMP, access: {} });
    expect(nothing.status).toBe(400);
    const systemRole = await call('POST', '/admin/users', { username: USER, temporaryPassword: TEMP, systemRole: 'OWNER', access: { positionIds: [pSales] } });
    expect(systemRole.status).toBe(400);
    expect(await prisma.user.count({ where: { username: USER } })).toBe(0);

    const r = await call('POST', '/admin/users', {
      username: USER,
      temporaryPassword: TEMP,
      access: {
        positionIds: [pSales, pStock],
        overrides: {},
        outletAccess: [
          { module: 'SALES', allOutlets: false, outletIds: [A] },
          { module: 'INVENTORY', allOutlets: false, outletIds: [B] },
        ],
      },
    });
    expect(r.status).toBe(201);
    userId = r.body?.['id'] as string;
  });

  test('first sign-in: every endpoint but change password is refused until the password changes', async () => {
    const s = await login(USER, TEMP);
    expect(s.status).toBe(200);
    expect(s.body?.['mustReset']).toBe(true);
    const blocked = await call('GET', `/sales-entries?outletId=${A}`, undefined, s.token);
    expect(blocked.status).toBe(403);
    expect(code(blocked)).toBe('AUTH_PASSWORD_RESET_REQUIRED');

    const changed = await call('POST', '/auth/change-password', { currentPassword: TEMP, newPassword: NEW_PASSWORD }, s.token);
    expect(changed.status).toBe(200);
    const fresh = await login(USER, NEW_PASSWORD);
    expect(fresh.body?.['mustReset']).toBe(false);
    tokUser = fresh.token;
    cookieUser = fresh.cookie;
  });

  test('Sales outlet access does not reach Inventory, and the reverse', async () => {
    expect((await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser)).status).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${B}`, undefined, tokUser)).status).toBe(404);
    expect((await call('GET', `/inventory/stock?outletId=${B}`, undefined, tokUser)).status).toBe(200);
    expect((await call('GET', `/inventory/stock?outletId=${A}`, undefined, tokUser)).status).toBe(404);
  });

  test('a list without an outlet returns only rows inside the module scope', async () => {
    const r = await call('GET', '/sales-entries?pageSize=100', undefined, tokUser);
    expect(r.status).toBe(200);
    const rows = (r.body?.['data'] as Array<{ outletId: string }>) ?? [];
    expect(rows.every((row) => row.outletId === A)).toBe(true);
  });

  test('a module the user has no permission in is refused, and so is a report', async () => {
    expect((await call('GET', '/purchase-requests', undefined, tokUser)).status).toBe(403);
    expect((await call('GET', '/analytics/sales?from=2026-01-01&to=2026-01-31', undefined, tokUser)).status).toBe(403);
  });

  test('an ordinary user cannot see any access configuration, including their own', async () => {
    expect((await call('GET', `/admin/users/${userId}/access`, undefined, tokUser)).status).toBe(403);
    expect((await call('GET', '/admin/positions', undefined, tokUser)).status).toBe(403);
    const me = await call('GET', '/auth/me', undefined, tokUser);
    expect(me.status).toBe(200);
    expect(me.text).not.toContain(P_SALES);
    expect(me.body).not.toHaveProperty('positions');
    expect(me.body).not.toHaveProperty('overrides');
    expect(Object.keys(me.body?.['permissions'] as object)).toContain('sales.entry.read');
  });

  test('the effective-access view explains each permission by its source', async () => {
    const r = await call('GET', `/admin/users/${userId}/access`);
    const perms = r.body?.['permissions'] as Array<{ key: string; allowed: boolean; source: string; fromPositions: string[] }>;
    const read = perms.find((p) => p.key === 'sales.entry.read')!;
    expect(read).toMatchObject({ allowed: true, source: 'POSITIONS' });
    expect(read.fromPositions.sort()).toEqual([P_SALES, P_STOCK].sort());
  });
});

describe('changes take effect on the next request', () => {
  test('a Deny removes a permission two positions grant; the old token is stale, a refresh carries the new access', async () => {
    const r = await call('PUT', `/admin/users/${userId}/access`, {
      version: await versionOf(userId),
      access: {
        positionIds: [pSales, pStock],
        overrides: { 'sales.entry.read': 'DENY', 'analytics.dashboard.read': 'GRANT' },
        outletAccess: [
          { module: 'SALES', allOutlets: false, outletIds: [A] },
          { module: 'INVENTORY', allOutlets: false, outletIds: [B] },
          { module: 'REPORTS', allOutlets: false, outletIds: [A] },
        ],
      },
    });
    expect(r.status).toBe(200);

    const stale = await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser);
    expect(stale.status).toBe(401);
    expect(code(stale)).toBe('AUTH_PERMISSIONS_STALE');

    expect(await renewUser()).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser)).status).toBe(403);
    expect((await call('GET', '/analytics/dashboard', undefined, tokUser)).status).toBe(200);
  });

  test('a baseline change reaches the holder and keeps their overrides', async () => {
    const pos = await call('GET', `/admin/positions/${pStock}`);
    const r = await call('PUT', `/admin/positions/${pStock}/permissions`, {
      keys: ['inventory.item.read', 'sales.entry.read'],
      version: pos.body?.['version'] as number,
    });
    expect(r.status).toBe(200);
    expect((await call('GET', `/inventory/stock?outletId=${B}`, undefined, tokUser)).status).toBe(401);
    expect(await renewUser()).toBe(200);
    expect((await call('GET', `/inventory/stock?outletId=${B}`, undefined, tokUser)).status).toBe(403);
    // The Deny is still there: sales.entry.read stays refused although two positions grant it.
    expect((await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser)).status).toBe(403);
    expect(await prisma.userPermissionOverride.count({ where: { userId } })).toBe(2);
  });

  test('archiving a position removes its contribution; reactivating restores it', async () => {
    await call('PUT', `/admin/users/${userId}/access`, {
      version: await versionOf(userId),
      access: { positionIds: [pSales], overrides: {}, outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: [A] }] },
    });
    expect(await renewUser()).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser)).status).toBe(200);

    expect((await call('POST', `/admin/positions/${pSales}/archive`)).status).toBe(200);
    expect(await renewUser()).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser)).status).toBe(403);

    expect((await call('POST', `/admin/positions/${pSales}/reactivate`)).status).toBe(200);
    expect(await renewUser()).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser)).status).toBe(200);
  });

  test('two saves with the same version: one wins, the other is a conflict', async () => {
    const version = await versionOf(userId);
    const body = (ids: string[]) => ({
      version,
      access: { positionIds: [pSales], overrides: {}, outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: ids }] },
    });
    const [x, y] = await Promise.all([
      call('PUT', `/admin/users/${userId}/access`, body([A])),
      call('PUT', `/admin/users/${userId}/access`, body([A, B]), tokOwner),
    ]);
    expect([x.status, y.status].sort(), `${x.text} | ${y.text}`).toEqual([200, 409]);
  });

  test('a position that was ever held cannot be deleted; an unused one can', async () => {
    expect((await call('DELETE', `/admin/positions/${pSales}`)).status).toBe(409);
    const spare = await call('POST', '/admin/positions', { name: P_SPARE });
    expect((await call('DELETE', `/admin/positions/${spare.body?.['id'] as string}`)).status).toBe(200);
  });
});

describe('outlets', () => {
  test('a disabled outlet leaves every scope, even when it is still listed for the user', async () => {
    const c = await call('POST', '/admin/outlets', { code: OUTLET_C, name: 'E2E AC Outlet C' }, tokOwner);
    expect(c.status).toBe(201);
    const C = c.body?.['id'] as string;
    await call('PUT', `/admin/users/${userId}/access`, {
      version: await versionOf(userId),
      access: { positionIds: [pSales], overrides: {}, outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: [A, C] }] },
    });
    expect(await renewUser()).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${C}`, undefined, tokUser)).status).toBe(200);

    expect((await call('PATCH', `/admin/outlets/${C}`, { isActive: false }, tokOwner)).status).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${C}`, undefined, tokUser)).status).toBe(404);
  });

  test('All outlets includes an outlet created later; a selected list does not', async () => {
    const other = await call('POST', '/admin/users', {
      username: OTHER,
      temporaryPassword: TEMP,
      access: { positionIds: [pSales], outletAccess: [{ module: 'SALES', allOutlets: true, outletIds: [] }] },
    });
    expect(other.status).toBe(201);
    await prisma.user.update({ where: { username: OTHER }, data: { mustReset: false } });
    const tokOther = (await login(OTHER, TEMP)).token;

    const d = await call('POST', '/admin/outlets', { code: OUTLET_D, name: 'E2E AC Outlet D' }, tokOwner);
    const D = d.body?.['id'] as string;
    expect((await call('GET', `/sales-entries?outletId=${D}`, undefined, tokOther)).status).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${D}`, undefined, tokUser)).status).toBe(404);
  });
});

describe('Owner and Admin protection', () => {
  test('Admin cannot disable, rename, reset or reconfigure the Owner; each attempt is audited', async () => {
    const disable = await call('POST', `/admin/users/${ownerId}/disable`, { reason: 'take over' });
    expect(disable.status).toBe(403);
    const reset = await call('POST', '/auth/admin/reset-password', { userId: ownerId, reason: 'take over' });
    expect(reset.status).toBe(403);
    const rename = await call('PATCH', `/admin/users/${ownerId}`, { username: 'not.the.owner' });
    expect(rename.status).toBe(403);
    const access = await call('PUT', `/admin/users/${ownerId}/access`, { version: 0, access: { positionIds: [pSales] } });
    expect([403, 409]).toContain(access.status);

    const owner = await prisma.user.findUniqueOrThrow({ where: { id: ownerId } });
    expect(owner.status).toBe('ACTIVE');
    expect(owner.systemRole).toBe('OWNER');
    expect(await prisma.auditLog.count({ where: { action: 'access.protected.refused', entityId: ownerId, actorId: adminId } })).toBeGreaterThanOrEqual(2);
  });

  test('the Owner cannot disable themselves, and nobody can create a second Owner', async () => {
    expect((await call('POST', `/admin/users/${ownerId}/disable`, { reason: 'oops' }, tokOwner)).status).toBe(409);
    let refused = false;
    try {
      await prisma.user.create({ data: { username: 'e2e.ac.owner2', passwordHash: 'x', systemRole: 'OWNER' } });
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
  });

  test('Admin cannot disable itself; only the Owner can disable and reactivate the Admin', async () => {
    expect((await call('POST', `/admin/users/${adminId}/disable`, { reason: 'self' })).status).toBe(409);
    expect((await call('POST', `/admin/users/${adminId}/disable`, { reason: 'Rotating the account' }, tokOwner)).status).toBe(200);
    expect((await call('GET', '/admin/users', undefined, tokAdmin)).status).toBe(401);
    expect((await call('POST', `/admin/users/${adminId}/reactivate`, { reason: 'Back' }, tokOwner)).status).toBe(200);
    tokAdmin = (await login(ADMIN, PASSWORD)).token;
    expect((await call('GET', '/admin/users')).status).toBe(200);
  });
});

describe('disable and password reset end the session at once', () => {
  test('a disabled user is refused on the next request, cannot refresh and cannot sign in; reactivation restores them', async () => {
    expect((await call('POST', `/admin/users/${userId}/disable`, { reason: 'Left' })).status).toBe(200);
    const next = await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser);
    expect(next.status).toBe(401);
    expect(code(next)).toBe('AUTH_ACCOUNT_DISABLED');
    expect((await refresh(cookieUser)).status).not.toBe(200);
    expect((await login(USER, NEW_PASSWORD)).status).toBe(403);

    expect((await call('POST', `/admin/users/${userId}/reactivate`, { reason: 'Back' })).status).toBe(200);
    const s = await login(USER, NEW_PASSWORD);
    expect(s.status).toBe(200);
    tokUser = s.token;
    cookieUser = s.cookie;
  });

  test('an ordinary user cannot reset passwords; Admin can, with a typed temporary password, and the old token dies', async () => {
    expect((await call('POST', '/auth/admin/reset-password', { userId: adminId, reason: 'nope' }, tokUser)).status).toBe(403);

    const r = await call('POST', '/auth/admin/reset-password', { userId, reason: 'Forgot it', temporaryPassword: TEMP });
    expect(r.status).toBe(200);
    expect((await call('GET', `/sales-entries?outletId=${A}`, undefined, tokUser)).status).toBe(401);
    const s = await login(USER, TEMP);
    expect(s.status).toBe(200);
    expect(s.body?.['mustReset']).toBe(true);
    expect((await login(USER, NEW_PASSWORD)).status).toBe(401);
  });

  test('no audit row written in this suite contains a password', async () => {
    const rows = await prisma.auditLog.findMany({ where: { OR: [{ entityId: userId }, { actorId: adminId }] } });
    const text = JSON.stringify(rows);
    expect(rows.length).toBeGreaterThan(5);
    for (const secret of [TEMP, NEW_PASSWORD, PASSWORD, '$argon2']) expect(text).not.toContain(secret);
  });
});
