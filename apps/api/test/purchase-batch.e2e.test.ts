/* eslint-disable @typescript-eslint/no-explicit-any -- JSON response bodies are asserted field by field */
// bun test apps/api
// Phase 3: purchase create and void move stock as one set-based batch. These
// pin down what the batching must not change (response, ledger, rollback) and
// the concurrency it must survive. Assumes `db:seed` has run.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { toBusinessDate } from '@bobs-momo/shared';
import { AppModule } from '../src/app.module';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { PasswordService } from '../src/modules/auth/password.service';

const prisma = new PrismaClient();
let app: INestApplication;
let url: string;
let token: string;
let outletId: string;
let vendorId: string;
let items: string[] = [];

const PASSWORD = 'saheed-momo-2026';
const BUYER = 'e2e.p3.buyer';
const VENDOR = 'E2E Phase3 Supplier';
const SKUS = ['ITM-E2E-P3-A', 'ITM-E2E-P3-B', 'ITM-E2E-P3-C', 'ITM-E2E-P3-D'];

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as Record<string, any>) : null,
  };
}

const code = (res: { body: Record<string, any> | null }) =>
  res.body?.['error']?.code as string | undefined;

const purchase = (lines: { itemId: string; quantity: number; unitPrice?: number }[]) =>
  api('POST', '/purchases', {
    outletId,
    vendorId,
    purchaseDate: toBusinessDate(),
    lines: lines.map((l) => ({ unitPrice: 50, ...l })),
  });

async function balance(itemId: string): Promise<number> {
  const s = await prisma.itemStock.findUnique({
    where: { itemId_outletId: { itemId, outletId } },
  });
  return Number(s?.qtyOnHand ?? 0);
}

async function ledgerSum(itemId: string): Promise<number> {
  const rows = await prisma.stockTransaction.findMany({
    where: { itemId, outletId },
  });
  return rows.reduce((acc, r) => acc + Number(r.signedQty), 0);
}

async function cleanup(): Promise<void> {
  await prisma.itemPriceHistory.deleteMany({
    where: { item: { sku: { in: SKUS } } },
  });
  await prisma.purchaseItem.deleteMany({
    where: { item: { sku: { in: SKUS } } },
  });
  await prisma.purchase.deleteMany({ where: { vendor: { name: VENDOR } } });
  await prisma.stockTransaction.deleteMany({
    where: { item: { sku: { in: SKUS } } },
  });
  const stocks = await prisma.itemStock.findMany({
    where: { item: { sku: { in: SKUS } } },
  });
  await prisma.outboxEvent.deleteMany({
    where: { aggregateId: { in: stocks.map((s) => s.id) } },
  });
  await prisma.itemStock.deleteMany({ where: { item: { sku: { in: SKUS } } } });
  await prisma.inventoryItem.deleteMany({ where: { sku: { in: SKUS } } });
  await prisma.vendor.deleteMany({ where: { name: VENDOR } });
  await prisma.user.deleteMany({ where: { username: BUYER } });
}

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.init();
  await app.listen(0);
  url = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');

  await cleanup();
  const hash = await app.get(PasswordService).hash(PASSWORD);
  outletId = (await prisma.outlet.findFirstOrThrow({ where: { code: 'BM-SAHEED' } })).id;
  const buyer = await prisma.user.create({
    data: {
      username: BUYER,
      passwordHash: hash,
      roleKey: 'PURCHASE_MANAGER',
      mustReset: false,
    },
  });
  await prisma.userOutlet.create({ data: { userId: buyer.id, outletId } });
  const res = await fetch(`${url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: BUYER, password: PASSWORD }),
  });
  token = ((await res.json()) as { accessToken: string }).accessToken;
  if (!token) throw new Error('could not sign in');

  const category = await prisma.itemCategory.findFirstOrThrow();
  const unit = await prisma.unit.findFirstOrThrow({ where: { code: 'KG' } });
  items = [];
  for (const [i, sku] of SKUS.entries()) {
    const item = await prisma.inventoryItem.create({
      data: {
        sku,
        name: `E2E Phase3 Item ${i}`,
        categoryId: category.id,
        unitId: unit.id,
      },
    });
    items.push(item.id);
  }
  vendorId = (await prisma.vendor.create({ data: { name: VENDOR } })).id;
});

afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
  await app?.close();
});

describe('the response contract', () => {
  test('a recorded purchase answers exactly what reading it back answers', async () => {
    const created = await api('POST', '/purchases', {
      outletId,
      vendorId,
      invoiceNo: 'P3/1',
      purchaseDate: toBusinessDate(),
      taxAmount: 12.5,
      lines: [
        { itemId: items[0], quantity: 3, unitPrice: 40 },
        { itemId: items[1], quantity: 1.25, unitPrice: 99.99 },
        { itemId: items[2], quantity: 7, unitPrice: 12 },
      ],
    });
    expect(created.status).toBe(201);
    const read = await api('GET', `/purchases/${created.body!['id']}`);
    const { priceWarnings, requestFulfilled, lines, ...head } = created.body!;
    const { lines: readLines, ...readHead } = read.body!;
    expect(head).toEqual(readHead);
    expect(priceWarnings).toEqual([]);
    expect(requestFulfilled).toBe(false);
    // balanceAfter is only known at write time; the read always says null.
    const strip = (ls: any[]) =>
      ls.map(({ balanceAfter: _b, ...l }) => l).sort((a, b) => a.itemId.localeCompare(b.itemId));
    expect(strip(lines)).toEqual(strip(readLines));
    for (const l of lines) expect(l.balanceAfter).toBe((await balance(l.itemId)).toFixed(3));
  });

  test('a void answers exactly what reading it back answers', async () => {
    const created = await purchase([
      { itemId: items[0]!, quantity: 2 },
      { itemId: items[1]!, quantity: 1 },
    ]);
    const voided = await api('POST', `/purchases/${created.body!['id']}/void`, {
      reason: 'Contract check',
    });
    expect(voided.status).toBe(200);
    const read = await api('GET', `/purchases/${created.body!['id']}`);
    expect(voided.body).toEqual(read.body);
    expect(voided.body!['status']).toBe('VOIDED');
    expect(voided.body!['voidReason']).toBe('Contract check');
  });
});

describe('the ledger', () => {
  test('every balance equals the sum of its ledger rows after creates and voids', async () => {
    const a = await purchase(items.map((itemId, i) => ({ itemId, quantity: i + 1 })));
    expect(a.status).toBe(201);
    await api('POST', `/purchases/${a.body!['id']}/void`, {
      reason: 'Ledger check',
    });
    for (const itemId of items)
      expect(await balance(itemId)).toBeCloseTo(await ledgerSum(itemId), 3);
  });

  test('each RECEIVED row records the balance the item reached', async () => {
    const before = await Promise.all(items.map(balance));
    const res = await purchase(items.map((itemId, i) => ({ itemId, quantity: 10 + i })));
    const rows = await prisma.stockTransaction.findMany({
      where: { sourceType: 'PURCHASE', sourceId: res.body!['id'] },
    });
    expect(rows.length).toBe(items.length);
    for (const [i, itemId] of items.entries()) {
      const row = rows.find((r) => r.itemId === itemId)!;
      expect(Number(row.balanceAfter)).toBeCloseTo(before[i]! + 10 + i, 3);
      expect(Number(row.signedQty)).toBeCloseTo(10 + i, 3);
    }
  });
});

describe('a failure leaves nothing behind', () => {
  test('an inactive item on the third line rolls back the whole bill', async () => {
    await prisma.inventoryItem.update({
      where: { id: items[2] },
      data: { isActive: false },
    });
    try {
      const before = await Promise.all(items.map(balance));
      const purchases = await prisma.purchase.count({ where: { vendorId } });
      const prices = await prisma.itemPriceHistory.count({
        where: { vendorId },
      });
      const res = await purchase(items.map((itemId) => ({ itemId, quantity: 5 })));
      expect(res.status).toBe(422);
      expect(code(res)).toBe('INVENTORY_ITEM_INACTIVE');
      expect(await Promise.all(items.map(balance))).toEqual(before);
      expect(await prisma.purchase.count({ where: { vendorId } })).toBe(purchases);
      expect(await prisma.itemPriceHistory.count({ where: { vendorId } })).toBe(prices);
    } finally {
      await prisma.inventoryItem.update({
        where: { id: items[2] },
        data: { isActive: true },
      });
    }
  });

  test('a conflict after the stock has moved rolls the stock back too', async () => {
    // Both bills pass the APPROVED check before their transactions; the loser
    // only learns it lost at the conditional request update, which runs after
    // its ledger rows and balances. Its whole batch has to roll back.
    const request = await prisma.purchaseRequest.create({
      data: {
        requestNo: `PR-E2E-P3-${Date.now()}`,
        outletId,
        status: 'APPROVED',
        requestedById: (await prisma.user.findFirstOrThrow({ where: { username: BUYER } })).id,
      },
    });
    try {
      const before = await Promise.all(items.map(balance));
      const body = {
        outletId,
        vendorId,
        requestId: request.id,
        purchaseDate: toBusinessDate(),
        lines: items.map((itemId) => ({ itemId, quantity: 3, unitPrice: 10 })),
      };
      const results = await Promise.all([api('POST', '/purchases', body), api('POST', '/purchases', body)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      for (const [i, itemId] of items.entries()) {
        expect(await balance(itemId)).toBeCloseTo(before[i]! + 3, 3);
        expect(await balance(itemId)).toBeCloseTo(await ledgerSum(itemId), 3);
      }
    } finally {
      await prisma.purchase.updateMany({ where: { requestId: request.id }, data: { requestId: null } });
      await prisma.purchaseRequest.delete({ where: { id: request.id } });
    }
  });

  test('an item that does not exist is a 404 and writes nothing', async () => {
    const purchases = await prisma.purchase.count({ where: { vendorId } });
    const res = await purchase([
      { itemId: items[0]!, quantity: 1 },
      { itemId: '00000000-0000-4000-8000-000000000000', quantity: 1 },
    ]);
    expect(res.status).toBe(404);
    expect(code(res)).toBe('INVENTORY_ITEM_NOT_FOUND');
    expect(await prisma.purchase.count({ where: { vendorId } })).toBe(purchases);
  });
});

describe('concurrency', () => {
  test('bills with the same items in opposite order all save, and stock adds up', async () => {
    const before = await Promise.all(items.map(balance));
    const forward = items.map((itemId) => ({ itemId, quantity: 1 }));
    const backward = [...forward].reverse();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => purchase(i % 2 === 0 ? forward : backward)),
    );
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
    for (const [i, itemId] of items.entries()) {
      expect(await balance(itemId)).toBeCloseTo(before[i]! + 8, 3);
      expect(await balance(itemId)).toBeCloseTo(await ledgerSum(itemId), 3);
    }
  });

  test('a void and a new bill on the same items at once both land', async () => {
    const first = await purchase([
      { itemId: items[0]!, quantity: 6 },
      { itemId: items[1]!, quantity: 4 },
    ]);
    const before = await Promise.all([balance(items[0]!), balance(items[1]!)]);
    const [voided, second] = await Promise.all([
      api('POST', `/purchases/${first.body!['id']}/void`, {
        reason: 'Race check',
      }),
      purchase([
        { itemId: items[1]!, quantity: 3 },
        { itemId: items[0]!, quantity: 2 },
      ]),
    ]);
    expect(voided.status).toBe(200);
    expect(second.status).toBe(201);
    expect(await balance(items[0]!)).toBeCloseTo(before[0]! - 6 + 2, 3);
    expect(await balance(items[1]!)).toBeCloseTo(before[1]! - 4 + 3, 3);
    for (const itemId of items.slice(0, 2)) {
      expect(await balance(itemId)).toBeCloseTo(await ledgerSum(itemId), 3);
    }
  });

  test('three voids of one bill at once reverse it exactly once', async () => {
    const bill = await purchase(items.map((itemId) => ({ itemId, quantity: 2 })));
    const before = await Promise.all(items.map(balance));
    const results = await Promise.all(
      [1, 2, 3].map((n) =>
        api('POST', `/purchases/${bill.body!['id']}/void`, {
          reason: `Tap ${n}`,
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    for (const [i, itemId] of items.entries())
      expect(await balance(itemId)).toBeCloseTo(before[i]! - 2, 3);
    expect(
      await prisma.stockTransaction.count({
        where: { sourceType: 'PURCHASE_VOID', sourceId: bill.body!['id'] },
      }),
    ).toBe(items.length);
  });
});

describe('low stock on a void', () => {
  test('a void that crosses the reorder level raises one alert and stamps the row', async () => {
    const itemId = items[3]!;
    const bill = await purchase([{ itemId, quantity: 50 }]);
    const stock = await prisma.itemStock.findUniqueOrThrow({
      where: { itemId_outletId: { itemId, outletId } },
    });
    await prisma.itemStock.update({
      where: { id: stock.id },
      data: { reorderLevel: Number(stock.qtyOnHand) - 10, lastAlertAt: null },
    });
    const res = await api('POST', `/purchases/${bill.body!['id']}/void`, {
      reason: 'Alert check',
    });
    expect(res.status).toBe(200);
    expect(
      await prisma.outboxEvent.count({
        where: { eventKey: 'LOW_STOCK', aggregateId: stock.id },
      }),
    ).toBe(1);
    const after = await prisma.itemStock.findUniqueOrThrow({
      where: { id: stock.id },
    });
    expect(after.lastAlertAt).not.toBeNull();
    // Stamped in UTC, like every other timestamp column.
    expect(Math.abs(after.lastAlertAt!.getTime() - Date.now())).toBeLessThan(5 * 60 * 1000);
  });
});
