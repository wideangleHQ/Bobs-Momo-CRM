// Dashboard user creation is one transaction: the account, its positions, its
// overrides and its outlet access per module either all exist or none do.
// Isolated database only, like every e2e suite.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { ACCESS_MODULES } from '@bobs-momo/shared';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { PasswordService } from '../src/modules/auth/password.service';

const prisma = new PrismaClient();
let app: INestApplication;
let url = '';
let token = '';
let ownerId = '';
let adminId = '';
let A = '';
let B = '';
let p1 = '';
let p2 = '';

const PASSWORD = 'saheed-momo-2026';
const ADMIN = 'e2e.uc.admin';
const PREFIX = 'e2e.uc.';
const POS = ['E2E UC One', 'E2E UC Two'];
const FAIL_TRIGGER = 'e2e_uc_fail_outlet';

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function rowsFor(username: string) {
  const user = await prisma.user.findUnique({ where: { username } });
  if (!user) return { user: 0, positions: 0, overrides: 0, modules: 0, outlets: 0, audit: 0 };
  return {
    user: 1,
    positions: await prisma.userPosition.count({ where: { userId: user.id } }),
    overrides: await prisma.userPermissionOverride.count({ where: { userId: user.id } }),
    modules: await prisma.userModuleAccess.count({ where: { userId: user.id } }),
    outlets: await prisma.userModuleOutlet.count({ where: { userId: user.id } }),
    audit: await prisma.auditLog.count({ where: { entityId: user.id, action: 'access.user.create' } }),
  };
}

async function cleanup() {
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${FAIL_TRIGGER} ON "UserModuleOutlet"`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${FAIL_TRIGGER}()`);
  const users = await prisma.user.findMany({ where: { username: { startsWith: PREFIX } }, select: { id: true } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ entityId: { in: users.map((u) => u.id) } }, { actorId: { in: users.map((u) => u.id) } }] } });
  await prisma.user.deleteMany({ where: { username: { startsWith: PREFIX } } });
  const positions = await prisma.position.findMany({ where: { name: { in: POS } }, select: { id: true } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: positions.map((p) => p.id) } } });
  await prisma.position.deleteMany({ where: { name: { in: POS } } });
}

beforeAll(async () => {
  const m = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = m.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  await app.listen(0);
  url = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');
  await cleanup();

  A = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-SAHEED' } })).id;
  B = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-PATIA' } })).id;
  ownerId = (await prisma.user.findFirstOrThrow({ where: { systemRole: 'OWNER' } })).id;
  const hash = await app.get(PasswordService).hash(PASSWORD);
  adminId = (await prisma.user.create({ data: { username: ADMIN, passwordHash: hash, systemRole: 'ADMIN', accessManaged: true, mustReset: false } })).id;
  const login = await fetch(`${url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: ADMIN, password: PASSWORD }),
  });
  token = ((await login.json()) as { accessToken: string }).accessToken;

  p1 = (await prisma.position.create({ data: { name: POS[0]!, nameKey: POS[0]!.toLowerCase(), permissions: { create: [{ permissionKey: 'sales.entry.read' }] } } })).id;
  p2 = (await prisma.position.create({ data: { name: POS[1]!, nameKey: POS[1]!.toLowerCase(), permissions: { create: [{ permissionKey: 'inventory.stock.read' }] } } })).id;
});

afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
  await app?.close();
});

describe('creating a dashboard user', () => {
  test('with one position', async () => {
    const r = await call('POST', '/admin/users', {
      username: `${PREFIX}one`,
      temporaryPassword: 'password1234',
      access: { positionIds: [p1], outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: [A] }] },
    });
    expect(r.status).toBe(201);
    expect(await rowsFor(`${PREFIX}one`)).toEqual({ user: 1, positions: 1, overrides: 0, modules: 1, outlets: 1, audit: 1 });
  });

  test('with several positions, overrides and outlet access for every module', async () => {
    const r = await call('POST', '/admin/users', {
      username: `${PREFIX}many`,
      temporaryPassword: 'password1234',
      access: {
        positionIds: [p1, p2],
        overrides: { 'sales.entry.read': 'DENY', 'analytics.sales.read': 'GRANT' },
        outletAccess: ACCESS_MODULES.map((module, i) =>
          i % 2 === 0 ? { module, allOutlets: false, outletIds: [A, B] } : { module, allOutlets: true, outletIds: [] },
        ),
      },
    });
    expect(r.status).toBe(201);
    // 8 modules; the 4 with selected outlets list 2 each.
    expect(await rowsFor(`${PREFIX}many`)).toEqual({ user: 1, positions: 2, overrides: 2, modules: 8, outlets: 8, audit: 1 });
    const user = await prisma.user.findUniqueOrThrow({ where: { username: `${PREFIX}many` } });
    const overrides = await prisma.userPermissionOverride.findMany({ where: { userId: user.id }, orderBy: { permissionKey: 'asc' } });
    expect(overrides.map((o) => [o.permissionKey, o.effect])).toEqual([
      ['analytics.sales.read', 'GRANT'],
      ['sales.entry.read', 'DENY'],
    ]);
    expect(await prisma.position.count({ where: { id: { in: [p1, p2] }, everAssigned: true } })).toBe(2);
  });

  test('a module listed twice is refused and nothing is written', async () => {
    const r = await call('POST', '/admin/users', {
      username: `${PREFIX}dupmodule`,
      temporaryPassword: 'password1234',
      access: {
        positionIds: [p1],
        outletAccess: [
          { module: 'SALES', allOutlets: false, outletIds: [A] },
          { module: 'SALES', allOutlets: true, outletIds: [] },
        ],
      },
    });
    expect(r.status).toBe(400);
    expect((await rowsFor(`${PREFIX}dupmodule`)).user).toBe(0);
  });

  test('an outlet repeated within a module is stored once', async () => {
    const r = await call('POST', '/admin/users', {
      username: `${PREFIX}dupoutlet`,
      temporaryPassword: 'password1234',
      access: { positionIds: [p1], outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: [A, A, B] }] },
    });
    expect(r.status).toBe(201);
    expect((await rowsFor(`${PREFIX}dupoutlet`)).outlets).toBe(2);
  });

  test('a failure while inserting outlet access rolls back the whole creation', async () => {
    // Fails the outlet-access insert for this test's username only, after the
    // account, positions, overrides and module rows were written in the same
    // transaction.
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION ${FAIL_TRIGGER}() RETURNS trigger AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM "User" WHERE id = NEW."userId" AND username = '${PREFIX}rollback') THEN
          RAISE EXCEPTION 'forced failure for the rollback test';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${FAIL_TRIGGER} BEFORE INSERT ON "UserModuleOutlet" FOR EACH ROW EXECUTE FUNCTION ${FAIL_TRIGGER}()`,
    );
    try {
      const r = await call('POST', '/admin/users', {
        username: `${PREFIX}rollback`,
        temporaryPassword: 'password1234',
        access: {
          positionIds: [p1, p2],
          overrides: { 'analytics.sales.read': 'GRANT' },
          outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: [A] }],
        },
      });
      expect(r.status).toBe(500);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${FAIL_TRIGGER} ON "UserModuleOutlet"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${FAIL_TRIGGER}()`);
    }
    expect(await rowsFor(`${PREFIX}rollback`)).toEqual({ user: 0, positions: 0, overrides: 0, modules: 0, outlets: 0, audit: 0 });
    expect(await prisma.userPosition.count({ where: { user: { username: `${PREFIX}rollback` } } })).toBe(0);

    // And the same request succeeds once the cause is gone: no half-made account blocks the username.
    const again = await call('POST', '/admin/users', {
      username: `${PREFIX}rollback`,
      temporaryPassword: 'password1234',
      access: { positionIds: [p1], outletAccess: [{ module: 'SALES', allOutlets: false, outletIds: [A] }] },
    });
    expect(again.status).toBe(201);
  });

  test('a duplicate username creates no second user', async () => {
    const r = await call('POST', '/admin/users', {
      username: `${PREFIX}ONE`,
      temporaryPassword: 'password1234',
      access: { positionIds: [p1] },
    });
    expect(r.status).toBe(409);
    expect(await prisma.user.count({ where: { username: `${PREFIX}one` } })).toBe(1);
  });

  test('Owner protection is unchanged', async () => {
    expect((await call('POST', `/admin/users/${ownerId}/disable`, { reason: 'take over' })).status).toBe(403);
    expect((await call('POST', '/auth/admin/reset-password', { userId: ownerId, reason: 'take over' })).status).toBe(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: ownerId } })).status).toBe('ACTIVE');
    expect(await prisma.auditLog.count({ where: { action: 'access.protected.refused', actorId: adminId } })).toBeGreaterThanOrEqual(2);
  });
});

describe('transaction shape', () => {
  test('creation runs a fixed number of statements inside the transaction, whatever the number of modules', async () => {
    const seen: string[] = [];
    const client = app.get((await import('../src/common/prisma/prisma.service')).PrismaService) as unknown as PrismaClient<
      Prisma.PrismaClientOptions,
      'query'
    >;
    let inTx = false;
    client.$on('query', (e) => {
      if (e.query === 'BEGIN') inTx = true;
      if (inTx) seen.push(e.query.slice(0, 40));
      if (e.query === 'COMMIT' || e.query === 'ROLLBACK') inTx = false;
    });
    const r = await call('POST', '/admin/users', {
      username: `${PREFIX}shape`,
      temporaryPassword: 'password1234',
      access: {
        positionIds: [p1, p2],
        overrides: { 'analytics.sales.read': 'GRANT' },
        outletAccess: ACCESS_MODULES.map((module) => ({ module, allOutlets: false, outletIds: [A, B] })),
      },
    });
    expect(r.status).toBe(201);
    // BEGIN, user, positions, everAssigned, overrides, module access, module outlets, audit, COMMIT.
    expect(seen.length).toBeLessThanOrEqual(9);
  });
});
