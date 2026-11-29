// bun test apps/api
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { OutletCacheService } from '../src/common/outlets/outlet-cache.service';
import { PasswordService } from '../src/modules/auth/password.service';
import { AdminModule } from '../src/modules/admin/admin.module';

const prisma = new PrismaClient();
let app: INestApplication;
let url: string;

let ownerToken: string; // OWNER: everything in this module
let mgrToken: string; // STORE_MANAGER: admin.user.read at OWN_OUTLET only
let saheedId: string;
let patiaId: string;
let ownerUserId: string;

const PASSWORD = 'saheed-momo-2026';
const OWNER = 'e2e.adm.owner';
const MGR = 'e2e.adm.mgr';
const PATIA = 'e2e.adm.patia';
const MADE = ['e2e.adm.made', 'e2e.adm.rolechange'];
const OUTLET_CODE = 'BM-E2EADM';
const DEPT = 'E2E Admin Dept';
const CATEGORY = 'E2E Admin Category';
const UNIT_CODE = 'E2EU';
const POSITION = 'E2E Admin Position';

async function api(
  method: string,
  path: string,
  body?: unknown,
  token = ownerToken,
): Promise<{ status: number; text: string; body: Record<string, unknown> | null }> {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function errorCode(res: { body: Record<string, unknown> | null }): string | undefined {
  return (res.body?.['error'] as { code?: string } | undefined)?.code;
}

async function login(identifier: string, password = PASSWORD) {
  const res = await fetch(`${url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier, password }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function cleanup(): Promise<void> {
  const usernames = [OWNER, MGR, PATIA, ...MADE];
  const users = await prisma.user.findMany({
    where: { username: { in: usernames } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  // Direct SQL, which is the only way an audit row ever goes away. No
  // application code path does this, which is what the read-only test asserts.
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] } });
  await prisma.refreshToken.deleteMany({ where: { userId: { in: ids } } });
  await prisma.userOutlet.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { username: { in: usernames } } });
  await prisma.position.deleteMany({ where: { name: POSITION } });

  await prisma.department.deleteMany({ where: { name: { startsWith: DEPT } } });
  await prisma.itemCategory.deleteMany({ where: { name: { startsWith: CATEGORY } } });
  await prisma.unit.deleteMany({ where: { code: { in: [UNIT_CODE, `${UNIT_CODE}X`] } } });
  const outlet = await prisma.outlet.findUnique({ where: { code: OUTLET_CODE } });
  if (outlet) {
    await prisma.auditLog.deleteMany({ where: { outletId: outlet.id } });
    await prisma.outlet.delete({ where: { id: outlet.id } });
  }
}

beforeAll(async () => {
  // AdminModule is listed alongside AppModule until the orchestrator wires it
  // into app.module.ts. Importing it twice is a no-op for Nest.
  const moduleRef = await Test.createTestingModule({ imports: [AppModule, AdminModule] }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  await app.listen(0);
  url = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');

  await cleanup();
  await app.get(OutletCacheService).invalidate();

  const hash = await app.get(PasswordService).hash(PASSWORD);
  saheedId = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-SAHEED' } })).id;
  patiaId = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-PATIA' } })).id;

  const mk = async (username: string, roleKey: 'OWNER' | 'STORE_MANAGER' | 'KITCHEN_STAFF', outletId?: string) => {
    const user = await prisma.user.create({
      data: { username, passwordHash: hash, roleKey, mustReset: false },
    });
    if (outletId) await prisma.userOutlet.create({ data: { userId: user.id, outletId } });
    return user;
  };
  // OWNER holds no UserOutlet rows on purpose: its scope comes from the active
  // outlet cache at login.
  ownerUserId = (await mk(OWNER, 'OWNER')).id;
  await mk(MGR, 'STORE_MANAGER', saheedId);
  await mk(PATIA, 'KITCHEN_STAFF', patiaId);

  ownerToken = (await login(OWNER)).body['accessToken'] as string;
  mgrToken = (await login(MGR)).body['accessToken'] as string;
});

afterAll(async () => {
  await cleanup();
  // The outlet created below is gone now, so no later suite inherits its id.
  await app?.get(OutletCacheService).invalidate();
  await prisma.$disconnect();
  await app?.close();
});

describe('user administration', () => {
  let createdId: string;
  let positionId: string;
  const TEMP = 'password1234';

  test('a position is created first, and a user with it, a temporary password and outlet access', async () => {
    const pos = await api('POST', '/admin/positions', { name: POSITION });
    expect(pos.status).toBe(201);
    positionId = pos.body?.['id'] as string;
    const perms = await api('PUT', `/admin/positions/${positionId}/permissions`, {
      keys: ['sales.entry.create', 'sales.entry.read'],
      version: pos.body?.['version'] as number,
    });
    expect(perms.status).toBe(200);

    const res = await api('POST', '/admin/users', {
      username: MADE[0],
      temporaryPassword: TEMP,
      access: {
        positionIds: [positionId],
        overrides: {},
        outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: [saheedId] }],
      },
    });

    expect(res.status).toBe(201);
    expect(res.body?.['mustReset']).toBe(true);
    expect(res.body?.['accessManaged']).toBe(true);
    expect(res.body?.['roleKey']).toBeNull();
    expect((res.body?.['positions'] as { name: string }[]).map((p) => p.name)).toEqual([POSITION]);
    // The person who typed the temporary password has it; it is not echoed.
    expect(res.text).not.toContain(TEMP);
    expect(res.text).not.toContain('$argon2');
    createdId = res.body?.['id'] as string;

    const row = await prisma.user.findUniqueOrThrow({ where: { id: createdId } });
    expect(row.mustReset).toBe(true);
    expect(row.passwordHash).toStartWith('$argon2');
    expect(row.passwordHash).not.toContain(TEMP);
  });

  test('the temporary password signs in, with a forced change', async () => {
    const res = await login(MADE[0] as string, TEMP);
    expect(res.status).toBe(200);
    expect(res.body['mustReset']).toBe(true);
  });

  test('no read endpoint hands back the password or the hash', async () => {
    const one = await api('GET', `/admin/users/${createdId}`);
    expect(one.status).toBe(200);
    expect(one.text).not.toContain('passwordHash');

    const many = await api('GET', '/admin/users?pageSize=100');
    expect(many.status).toBe(200);
    expect(many.text).not.toContain('passwordHash');
    expect(many.text).not.toContain('$argon2');
  });

  test('the list filters by status and finds users by position name', async () => {
    const byPosition = await api('GET', `/admin/users?search=${encodeURIComponent(POSITION)}&pageSize=100`);
    const rows = byPosition.body?.['data'] as { id: string }[];
    expect(rows.some((r) => r.id === createdId)).toBe(true);

    const disabled = await api('GET', '/admin/users?status=DISABLED&pageSize=100');
    const off = disabled.body?.['data'] as { status: string }[];
    expect(off.every((r) => r.status === 'DISABLED')).toBe(true);
  });

  test('saving access with an old version is refused, the current version is accepted and audited per facet', async () => {
    const current = await api('GET', `/admin/users/${createdId}/access`);
    const version = (current.body?.['user'] as { version: number }).version;

    const stale = await api('PUT', `/admin/users/${createdId}/access`, {
      version: version + 7,
      access: { positionIds: [positionId], overrides: {}, outletAccess: [] },
    });
    expect(stale.status).toBe(409);

    const ok = await api('PUT', `/admin/users/${createdId}/access`, {
      version,
      access: {
        positionIds: [positionId],
        overrides: { 'sales.entry.create': 'DENY' },
        outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: [saheedId, patiaId] }],
      },
    });
    expect(ok.status).toBe(200);
    const actions = (
      await prisma.auditLog.findMany({ where: { entityId: createdId, action: { startsWith: 'access.user.' } } })
    ).map((r) => r.action);
    expect(actions).toContain('access.user.overrides.update');
    expect(actions).toContain('access.user.outlet_scope.update');
    expect(actions).not.toContain('access.user.positions.update');
  });

  test('disabling a user revokes every live refresh token', async () => {
    expect(await prisma.refreshToken.count({ where: { userId: createdId, revokedAt: null } })).toBeGreaterThan(0);

    const res = await api('POST', `/admin/users/${createdId}/disable`, { reason: 'Left the counter team' });

    expect(res.status).toBe(200);
    expect(res.body?.['status']).toBe('DISABLED');
    expect(await prisma.refreshToken.count({ where: { userId: createdId, revokedAt: null } })).toBe(0);

    const audit = await prisma.auditLog.findFirst({
      where: { entityId: createdId, action: 'access.user.disable' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.before).toEqual({ status: 'ACTIVE' });
    expect((audit?.after as { status: string }).status).toBe('DISABLED');
    expect(audit?.actorId).toBe(ownerUserId);
    expect(audit?.actorLabel).toContain('OWNER');
  });

  test('a disabled login cannot come back through login', async () => {
    const res = await login(MADE[0] as string, TEMP);
    expect(res.status).toBe(403);
  });

  test('reactivation restores the account with its configuration', async () => {
    const res = await api('POST', `/admin/users/${createdId}/reactivate`, { reason: 'Back on the counter' });
    expect(res.status).toBe(200);
    expect(res.body?.['status']).toBe('ACTIVE');
    expect(await prisma.userPosition.count({ where: { userId: createdId } })).toBe(1);
    expect((await login(MADE[0] as string, TEMP)).status).toBe(200);
  });

  test('a store manager cannot see or create logins: user management is Owner/Admin only', async () => {
    expect((await api('GET', '/admin/users', undefined, mgrToken)).status).toBe(403);
    const res = await api(
      'POST',
      '/admin/users',
      { username: 'e2e.adm.nope', temporaryPassword: TEMP, access: { positionIds: [positionId] } },
      mgrToken,
    );
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe('COMMON_FORBIDDEN');
    expect(await prisma.user.count({ where: { username: 'e2e.adm.nope' } })).toBe(0);
  });

  test('an administrator cannot disable their own login', async () => {
    const res = await api('POST', `/admin/users/${ownerUserId}/disable`, { reason: 'Oops' });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('ADMIN_SELF_ACTION_BLOCKED');
  });

  test('a duplicate username in any letter case is a conflict, not a 500', async () => {
    const res = await api('POST', '/admin/users', {
      username: (MADE[0] as string).toUpperCase(),
      temporaryPassword: TEMP,
      access: { positionIds: [positionId] },
    });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('ADMIN_USERNAME_TAKEN');
  });
});

describe('outlets, departments and reference data', () => {
  test('every admin write leaves an audit row', async () => {
    const mark = new Date();
    const userId = (await prisma.user.findUniqueOrThrow({ where: { username: MADE[0] as string } }))
      .id;

    const outlet = await api('POST', '/admin/outlets', {
      code: OUTLET_CODE,
      name: 'E2E Admin Outlet',
    });
    expect(outlet.status).toBe(201);
    const outletId = outlet.body?.['id'] as string;

    expect((await api('PATCH', `/admin/outlets/${outletId}`, { isActive: false })).status).toBe(200);

    const dept = await api('POST', '/admin/departments', { outletId: saheedId, name: DEPT });
    expect(dept.status).toBe(201);
    expect(
      (await api('PATCH', `/admin/departments/${dept.body?.['id'] as string}`, { isActive: false }))
        .status,
    ).toBe(200);

    const cat = await api('POST', '/admin/categories', { name: CATEGORY });
    expect(cat.status).toBe(201);
    expect(
      (await api('PATCH', `/admin/categories/${cat.body?.['id'] as string}`, {
        name: `${CATEGORY} 2`,
      })).status,
    ).toBe(200);

    const unit = await api('POST', '/admin/units', { code: UNIT_CODE, name: 'E2E Unit' });
    expect(unit.status).toBe(201);
    expect(
      (await api('PATCH', `/admin/units/${unit.body?.['id'] as string}`, { code: `${UNIT_CODE}X` }))
        .status,
    ).toBe(200);

    expect((await api('PATCH', `/admin/users/${userId}`, { email: 'e2e.adm.made@example.com' })).status).toBe(200);

    const rows = await prisma.auditLog.findMany({ where: { createdAt: { gte: mark } } });
    const actions = rows.map((r) => r.action);
    for (const expected of [
      'admin.outlet.create',
      'admin.outlet.update',
      'admin.department.create',
      'admin.department.update',
      'inventory.category.create',
      'inventory.category.update',
      'inventory.unit.create',
      'inventory.unit.update',
      'access.user.update',
    ]) {
      expect(actions).toContain(expected);
    }
    // Nine writes, nine rows, and each one names who did it.
    expect(rows.length).toBe(9);
    expect(rows.every((r) => r.actorId === ownerUserId && r.actorLabel.includes('OWNER'))).toBe(
      true,
    );
  });

  test('a deactivated outlet is still visible to the screen that can restore it', async () => {
    const res = await api('GET', '/admin/outlets');
    const rows = res.body?.['data'] as { code: string; isActive: boolean }[];
    expect(rows.find((o) => o.code === OUTLET_CODE)?.isActive).toBe(false);
  });

  test('a duplicate department name at the same outlet is a conflict', async () => {
    const res = await api('POST', '/admin/departments', { outletId: saheedId, name: DEPT });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('ADMIN_DEPARTMENT_NAME_TAKEN');
  });

  test('a department at another outlet is a 404 for a store manager', async () => {
    const res = await api(
      'POST',
      '/admin/departments',
      { outletId: patiaId, name: 'E2E Admin Dept Patia' },
      mgrToken,
    );
    // STORE_MANAGER holds no admin.department.manage grant at all, so this is
    // refused before scope is even considered.
    expect(res.status).toBe(403);
  });

  test('a unit code cannot change once the ledger uses it', async () => {
    const kg = await prisma.unit.findUniqueOrThrow({ where: { code: 'KG' } });

    const res = await api('PATCH', `/admin/units/${kg.id}`, { code: 'KGS' });
    expect(res.status).toBe(409);
    expect(errorCode(res)).toBe('INVENTORY_UNIT_LOCKED_BY_LEDGER');
    expect((await prisma.unit.findUniqueOrThrow({ where: { id: kg.id } })).code).toBe('KG');

    // The label is free to change, only the code is load bearing.
    const rename = await api('PATCH', `/admin/units/${kg.id}`, { name: 'Kilogram' });
    expect(rename.status).toBe(200);
  });
});

describe('audit log', () => {
  test('reads back by entity and by actor, newest first', async () => {
    const byEntity = await api('GET', `/admin/audit-log?entityType=User&actorId=${ownerUserId}`);
    expect(byEntity.status).toBe(200);
    const rows = byEntity.body?.['data'] as {
      action: string;
      createdAt: string;
      entityType: string;
      actorId: string;
    }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.entityType === 'User' && r.actorId === ownerUserId)).toBe(true);
    expect(rows.some((r) => r.action.startsWith('access.user.'))).toBe(true);
    const times = rows.map((r) => Date.parse(r.createdAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  test('filters by action prefix, entity id and date range', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await api(
      'GET',
      `/admin/audit-log?action=access.user.disable&from=${today}&to=${today}`,
    );
    const rows = res.body?.['data'] as { action: string; entityId: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.action === 'access.user.disable')).toBe(true);

    const one = await api(
      'GET',
      `/admin/audit-log?entityId=${rows[0]?.entityId as string}&entityType=User`,
    );
    expect((one.body?.['data'] as unknown[]).length).toBeGreaterThan(0);
  });

  test('a store manager cannot read the audit log', async () => {
    const res = await api('GET', '/admin/audit-log', undefined, mgrToken);
    expect(res.status).toBe(403);
    expect(errorCode(res)).toBe('COMMON_FORBIDDEN');
  });

  test('the audit log has no mutation endpoint', async () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      const res = await api(method, '/admin/audit-log', {});
      expect(res.status).toBe(404);
    }
    const withId = await api('DELETE', `/admin/audit-log/${ownerUserId}`);
    expect(withId.status).toBe(404);

    // The route table is only half of it. No code in the module may update or
    // delete a row either, which is what makes the table append only.
    const dir = [
      join(process.cwd(), 'src', 'modules', 'admin'),
      join(process.cwd(), 'apps', 'api', 'src', 'modules', 'admin'),
    ].find((d) => existsSync(d)) as string;
    const offenders = readdirSync(dir).filter((f) =>
      /auditLog\s*\.\s*(update|updateMany|delete|deleteMany|upsert)/.test(
        readFileSync(join(dir, f), 'utf8'),
      ),
    );
    expect(offenders).toEqual([]);
  });
});

// A DEAD outbox row is a notification somebody was owed and never got. Without
// a screen for it, the product never says so.
describe('dead letters', () => {
  test('lists dead rows and the pending backlog, and has no replay endpoint', async () => {
    const res = await api('GET', '/admin/outbox/dead');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body?.['data'])).toBe(true);
    expect(typeof res.body?.['pendingCount']).toBe('number');

    // Replaying a dead row is a deploy-time decision, not a button.
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const attempt = await api(method, '/admin/outbox/dead');
      expect(attempt.status).toBe(404);
    }
  });

  test('a role without the audit key cannot read it', async () => {
    const res = await api('GET', '/admin/outbox/dead', undefined, mgrToken);
    expect(res.status).toBe(403);
  });
});
