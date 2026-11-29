/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies are asserted field by field */
// bun test apps/api
// Phase 3: checklist submit, template update and bulk shifts write in batches.
// These pin down what batching must not change and the concurrent requests it
// must survive. Assumes `db:seed` has run.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { PasswordService } from '../src/modules/auth/password.service';

const prisma = new PrismaClient();
let app: INestApplication;
let url: string;
let opsToken: string;
let mgrToken: string;
let outletId: string;
let staff: string[] = [];

const PASSWORD = 'saheed-momo-2026';
const OPS = 'e2e.p3.ops';
const MGR = 'e2e.p3.mgr';
const CODE_PREFIX = 'BM-EMP-96';
const TEMPLATE_PREFIX = 'E2E_P3_';
// Far enough ahead that no other suite's shifts are near these.
const YEAR = 2041;
let dayCounter = 0;
const nextDate = () => {
  dayCounter++;
  return new Date(Date.UTC(YEAR, 0, 1) + dayCounter * 86_400_000).toISOString().slice(0, 10);
};

async function api(method: string, path: string, body?: unknown, token = opsToken) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}
const code = (res: { body: Record<string, any> | null }) => res.body?.['error']?.code as string | undefined;

async function cleanup(): Promise<void> {
  const users = await prisma.user.findMany({ where: { username: { in: [OPS, MGR] } } });
  const employees = await prisma.employee.findMany({
    where: { OR: [{ userId: { in: users.map((u) => u.id) } }, { employeeCode: { startsWith: CODE_PREFIX } }] },
  });
  const employeeIds = employees.map((e) => e.id);
  const templates = await prisma.checklistTemplate.findMany({ where: { code: { startsWith: TEMPLATE_PREFIX } } });
  const tasks = await prisma.task.findMany({
    where: {
      OR: [
        { templateId: { in: templates.map((t) => t.id) } },
        { title: { startsWith: 'Fix: E2E P3 ' } },
        { createdById: { in: employeeIds } },
      ],
    },
  });
  const taskIds = tasks.map((t) => t.id);
  await prisma.outboxEvent.deleteMany({ where: { aggregateId: { in: taskIds } } });
  await prisma.auditLog.deleteMany({ where: { entityType: 'Task', entityId: { in: taskIds } } });
  await prisma.task.deleteMany({ where: { id: { in: taskIds }, parentTaskId: { not: null } } });
  await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
  await prisma.checklistTemplate.deleteMany({ where: { id: { in: templates.map((t) => t.id) } } });
  await prisma.shift.deleteMany({ where: { employeeId: { in: employeeIds } } });
  await prisma.employee.deleteMany({ where: { id: { in: employeeIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: users.map((u) => u.id) } } });
  await prisma.user.deleteMany({ where: { username: { in: [OPS, MGR] } } });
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

  const hash = await app.get(PasswordService).hash(PASSWORD);
  outletId = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-SAHEED' } })).id;
  let seq = 9601;
  const employee = (userId: string | null, name: string) =>
    prisma.employee.create({
      data: {
        employeeCode: `BM-EMP-${seq++}`,
        userId,
        fullName: `E2E P3 ${name}`,
        phone: '9937960001',
        outletId,
        joinedOn: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
  const ops = await prisma.user.create({
    data: { username: OPS, passwordHash: hash, roleKey: 'OPERATIONS_MANAGER', mustReset: false },
  });
  await employee(ops.id, 'ops');
  const mgr = await prisma.user.create({
    data: { username: MGR, passwordHash: hash, roleKey: 'STORE_MANAGER', mustReset: false },
  });
  await prisma.userOutlet.create({ data: { userId: mgr.id, outletId } });
  await employee(mgr.id, 'mgr');
  staff = [(await employee(null, 'cook one')).id, (await employee(null, 'cook two')).id];

  const login = async (identifier: string) => {
    const res = await fetch(`${url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier, password: PASSWORD }),
    });
    const token = ((await res.json()) as { accessToken?: string }).accessToken;
    if (!token) throw new Error(`could not sign in as ${identifier}`);
    return token;
  };
  opsToken = await login(OPS);
  mgrToken = await login(MGR);
});

afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
  await app?.close();
});

let templateSeq = 0;
async function template(items: { label: string; failCreatesTask?: boolean }[]) {
  const res = await api('POST', '/checklist-templates', {
    code: `${TEMPLATE_PREFIX}${Date.now().toString(36).toUpperCase()}_${templateSeq++}`,
    name: 'E2E P3 checklist',
    items: items.map((i, n) => ({ sortOrder: n + 1, ...i })),
  });
  expect(res.status).toBe(201);
  return res.body as { id: string; items: { id: string; sortOrder: number; label: string }[] };
}

describe('checklist submit', () => {
  const ITEMS = [
    { label: 'E2E P3 hob clean' },
    { label: 'E2E P3 drain clear', failCreatesTask: true },
    { label: 'E2E P3 hood filter', failCreatesTask: true },
    { label: 'E2E P3 floor dry' },
  ];

  test('four submits at once create each follow-up exactly once', async () => {
    const tpl = await template(ITEMS);
    const task = await api('POST', '/tasks', { title: 'E2E P3 audit race', outletId, templateId: tpl.id });
    expect(task.status).toBe(201);
    const results = tpl.items.map((i) => ({
      templateItemId: i.id,
      result: i.sortOrder === 2 || i.sortOrder === 3 ? 'FAIL' : 'PASS',
      note: 'E2E P3 race',
    }));
    const runs = await Promise.all(
      [1, 2, 3, 4].map(() => api('POST', `/tasks/${task.body!['id']}/checklist`, { results })),
    );
    expect(runs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const children = await prisma.task.findMany({ where: { parentTaskId: task.body!['id'] } });
    expect(children.map((c) => c.title).sort()).toEqual(['Fix: E2E P3 drain clear', 'Fix: E2E P3 hood filter']);
    expect(
      await prisma.outboxEvent.count({
        where: { eventKey: 'AUDIT_ITEM_FAILED', aggregateId: { in: children.map((c) => c.id) } },
      }),
    ).toBe(2);
    expect(await prisma.taskChecklistResult.count({ where: { taskId: task.body!['id'] } })).toBe(4);
    // Every caller is told about the same two follow-ups.
    for (const run of runs) {
      expect(run.body!['followUpTasks'].map((f: { id: string }) => f.id).sort()).toEqual(
        children.map((c) => c.id).sort(),
      );
    }
  });

  test('the response carries the stored rows, and a resubmit overwrites them', async () => {
    const tpl = await template(ITEMS);
    const task = await api('POST', '/tasks', { title: 'E2E P3 audit resubmit', outletId, templateId: tpl.id });
    const first = tpl.items.map((i) => ({ templateItemId: i.id, result: 'PASS', note: null }));
    const a = await api('POST', `/tasks/${task.body!['id']}/checklist`, { results: first });
    expect(a.status).toBe(200);
    expect(a.body!['task'].status).toBe('COMPLETED');
    expect(a.body!['followUpTasks']).toEqual([]);

    const second = tpl.items.map((i) => ({
      templateItemId: i.id,
      result: i.sortOrder === 2 ? 'FAIL' : 'NA',
      note: `E2E P3 note ${i.sortOrder}`,
    }));
    const b = await api('POST', `/tasks/${task.body!['id']}/checklist`, { results: second });
    expect(b.status).toBe(200);
    expect(b.body!['task'].completedAt).toBe(a.body!['task'].completedAt);
    const stored = await prisma.taskChecklistResult.findMany({ where: { taskId: task.body!['id'] } });
    expect(stored.length).toBe(4);
    const view = (rows: any[]) =>
      rows
        .map((r) => ({ templateItemId: r.templateItemId, result: r.result, note: r.note, attachmentId: r.attachmentId }))
        .sort((x, y) => x.templateItemId.localeCompare(y.templateItemId));
    expect(view(b.body!['results'])).toEqual(view(stored));
    expect(view(stored).map((r) => r.result).sort()).toEqual(['FAIL', 'NA', 'NA', 'NA']);
    expect(b.body!['followUpTasks'].length).toBe(1);
  });

  test('the same item twice in one body: the last answer is stored, as before', async () => {
    const tpl = await template(ITEMS);
    const task = await api('POST', '/tasks', { title: 'E2E P3 audit duplicate', outletId, templateId: tpl.id });
    const results = tpl.items.map((i) => ({ templateItemId: i.id, result: 'PASS' }));
    results.push({ templateItemId: tpl.items[0]!.id, result: 'NA' });
    const res = await api('POST', `/tasks/${task.body!['id']}/checklist`, { results });
    expect(res.status).toBe(200);
    const row = await prisma.taskChecklistResult.findUniqueOrThrow({
      where: { taskId_templateItemId: { taskId: task.body!['id'], templateItemId: tpl.items[0]!.id } },
    });
    expect(row.result).toBe('NA');
  });
});

describe('template update', () => {
  test('two edits at once leave one editor\'s list, never a mix', async () => {
    for (let round = 0; round < 4; round++) {
      const tpl = await template(Array.from({ length: 5 }, (_, i) => ({ label: `E2E P3 start ${i}` })));
      const listA = Array.from({ length: 5 }, (_, i) => ({ sortOrder: i + 1, label: `E2E P3 alpha ${i}` }));
      const listB = Array.from({ length: 3 }, (_, i) => ({ sortOrder: i + 1, label: `E2E P3 bravo ${i}` }));
      const [a, b] = await Promise.all([
        api('PATCH', `/checklist-templates/${tpl.id}`, { items: listA }),
        api('PATCH', `/checklist-templates/${tpl.id}`, { items: listB }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const items = await prisma.checklistTemplateItem.findMany({
        where: { templateId: tpl.id },
        orderBy: { sortOrder: 'asc' },
      });
      const labels = items.map((i) => i.label);
      const allA = labels.length === 5 && labels.every((l) => l.includes('alpha'));
      const allB = labels.length === 3 && labels.every((l) => l.includes('bravo'));
      expect({ round, labels, ok: allA || allB }).toEqual({ round, labels, ok: true });
    }
  });

  test('the response is the stored template, and unused dropped items go', async () => {
    const tpl = await template(Array.from({ length: 4 }, (_, i) => ({ label: `E2E P3 keep ${i}` })));
    const res = await api('PATCH', `/checklist-templates/${tpl.id}`, {
      name: 'E2E P3 renamed',
      items: [
        { sortOrder: 1, label: 'E2E P3 first', requiresNote: true },
        { sortOrder: 3, label: 'E2E P3 third', failCreatesTask: true },
        { sortOrder: 7, label: 'E2E P3 seventh', requiresPhoto: true },
      ],
    });
    expect(res.status).toBe(200);
    const read = await api('GET', `/checklist-templates/${tpl.id}`);
    expect(res.body).toEqual(read.body);
    expect(res.body!['name']).toBe('E2E P3 renamed');
    expect(res.body!['items'].map((i: any) => [i.sortOrder, i.label, i.requiresNote, i.requiresPhoto, i.failCreatesTask])).toEqual([
      [1, 'E2E P3 first', true, false, false],
      [3, 'E2E P3 third', false, false, true],
      [7, 'E2E P3 seventh', false, true, false],
    ]);
    // Updated in place: item 1 keeps its id.
    expect(res.body!['items'][0].id).toBe(tpl.items[0]!.id);
  });

  test('a name-only edit leaves the items alone; an unknown id is a 404', async () => {
    const tpl = await template([{ label: 'E2E P3 only item' }]);
    const res = await api('PATCH', `/checklist-templates/${tpl.id}`, { isActive: false });
    expect(res.status).toBe(200);
    expect(res.body!['isActive']).toBe(false);
    expect(res.body!['items'].length).toBe(1);
    const missing = await api('PATCH', `/checklist-templates/${crypto.randomUUID()}`, { name: 'E2E P3 nobody' });
    expect(missing.status).toBe(404);
    expect(code(missing)).toBe('TEMPLATE_NOT_FOUND');
  });
});

describe('bulk shifts', () => {
  const shift = (employeeId: string, shiftDate: string, startsAt: string, endsAt: string) => ({
    employeeId,
    outletId,
    shiftDate,
    startsAt,
    endsAt,
  });

  test('two overlapping rosters at once: one lands, the other is refused', async () => {
    for (let round = 0; round < 4; round++) {
      const date = nextDate();
      const [a, b] = await Promise.all([
        api('POST', '/shifts/bulk', { shifts: [shift(staff[0]!, date, '09:00', '17:00'), shift(staff[1]!, date, '09:00', '17:00')] }, mgrToken),
        api('POST', '/shifts/bulk', { shifts: [shift(staff[1]!, date, '12:00', '20:00'), shift(staff[0]!, date, '13:00', '21:00')] }, mgrToken),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect(code(a.status === 409 ? a : b)).toBe('SHIFT_OVERLAP');
      const stored = await prisma.shift.count({
        where: { employeeId: { in: staff }, shiftDate: new Date(`${date}T00:00:00.000Z`) },
      });
      expect(stored).toBe(2);
    }
  });

  test('a single create racing a bulk for the same hours: exactly one lands', async () => {
    const date = nextDate();
    const [one, bulk] = await Promise.all([
      api('POST', '/shifts', shift(staff[0]!, date, '10:00', '14:00'), mgrToken),
      api('POST', '/shifts/bulk', { shifts: [shift(staff[0]!, date, '11:00', '15:00')] }, mgrToken),
    ]);
    expect([one.status, bulk.status].sort()).toEqual([201, 409]);
    expect(
      await prisma.shift.count({ where: { employeeId: staff[0], shiftDate: new Date(`${date}T00:00:00.000Z`) } }),
    ).toBe(1);
  });

  test('overlap inside one roster is refused and nothing lands', async () => {
    const date = nextDate();
    const res = await api(
      'POST',
      '/shifts/bulk',
      { shifts: [shift(staff[0]!, date, '06:00', '10:00'), shift(staff[1]!, date, '06:00', '10:00'), shift(staff[0]!, date, '09:00', '12:00')] },
      mgrToken,
    );
    expect(res.status).toBe(409);
    expect(code(res)).toBe('SHIFT_OVERLAP');
    expect(await prisma.shift.count({ where: { shiftDate: new Date(`${date}T00:00:00.000Z`), employeeId: { in: staff } } })).toBe(0);
  });

  test('the first failing shift in roster order decides the error, as before', async () => {
    const date = nextDate();
    await api('POST', '/shifts', shift(staff[0]!, date, '09:00', '17:00'), mgrToken);
    const clashFirst = await api(
      'POST',
      '/shifts/bulk',
      { shifts: [shift(staff[0]!, date, '10:00', '11:00'), shift(crypto.randomUUID(), date, '10:00', '11:00')] },
      mgrToken,
    );
    expect(code(clashFirst)).toBe('SHIFT_OVERLAP');
    expect(clashFirst.body!['error'].details.existingShiftId).toBeTruthy();
    const unknownFirst = await api(
      'POST',
      '/shifts/bulk',
      { shifts: [shift(crypto.randomUUID(), date, '10:00', '11:00'), shift(staff[0]!, date, '10:00', '11:00')] },
      mgrToken,
    );
    expect(code(unknownFirst)).toBe('EMPLOYEE_NOT_FOUND');
  });

  test('the bulk response matches the stored shifts, night shifts included', async () => {
    const date = nextDate();
    const res = await api(
      'POST',
      '/shifts/bulk',
      { shifts: [shift(staff[0]!, date, '22:00', '06:00'), { ...shift(staff[1]!, date, '14:00', '22:00'), note: 'E2E P3 close' }] },
      mgrToken,
    );
    expect(res.status).toBe(201);
    expect(res.body!['created']).toBe(2);
    const list = await api('GET', `/shifts?from=${date}&to=${date}&pageSize=100`, undefined, mgrToken);
    const byId = new Map(list.body!['data'].map((s: any) => [s.id, s]));
    for (const s of res.body!['shifts']) expect(s).toEqual(byId.get(s.id));
    expect(res.body!['shifts'].map((s: any) => s.employeeId)).toEqual([staff[0], staff[1]]);
    const night = res.body!['shifts'][0];
    expect(new Date(night.endsAt).getTime() - new Date(night.startsAt).getTime()).toBe(8 * 3_600_000);
  });
});
