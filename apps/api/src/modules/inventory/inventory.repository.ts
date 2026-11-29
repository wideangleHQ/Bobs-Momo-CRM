import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

type Tx = Prisma.TransactionClient;

export interface LockedStockRow {
  id: string;
  itemId: string;
  outletId: string;
  qtyOnHand: Prisma.Decimal;
  reorderLevel: Prisma.Decimal | null;
  lastAlertAt: Date | null;
}

// Queries only. Nothing here decides what a missing row means or whether a
// balance is allowed to go negative.
@Injectable()
export class InventoryRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Locks the balance rows for these item and outlet pairs, creating any that
   * do not exist yet. Two statements whatever the number of pairs.
   *
   * The insert has to happen before the lock: FOR UPDATE on a row that does not
   * exist locks nothing, and two concurrent first transactions would otherwise
   * create two balance rows for the same pair. The rows are locked in id order,
   * so two transactions touching the same items always queue instead of
   * deadlocking, whatever order their lines arrived in.
   */
  async lockStocks(
    tx: Tx,
    pairs: { itemId: string; outletId: string }[],
  ): Promise<LockedStockRow[]> {
    const itemIds = pairs.map((p) => p.itemId);
    const outletIds = pairs.map((p) => p.outletId);
    await tx.$executeRaw`
      INSERT INTO "ItemStock" ("id", "itemId", "outletId", "qtyOnHand", "updatedAt")
      SELECT gen_random_uuid(), k."itemId", k."outletId", 0, (now() AT TIME ZONE 'UTC')
      FROM unnest(${itemIds}::uuid[], ${outletIds}::uuid[]) AS k("itemId", "outletId")
      ON CONFLICT ("itemId", "outletId") DO NOTHING`;

    return tx.$queryRaw<LockedStockRow[]>`
      SELECT s."id", s."itemId", s."outletId", s."qtyOnHand", s."reorderLevel", s."lastAlertAt"
      FROM "ItemStock" s
      JOIN unnest(${itemIds}::uuid[], ${outletIds}::uuid[]) AS k("itemId", "outletId")
        ON s."itemId" = k."itemId" AND s."outletId" = k."outletId"
      ORDER BY s."id"
      FOR UPDATE OF s`;
  }

  /** New balances, and the alert stamp where an alert fired, in one statement. */
  async writeBalances(
    tx: Tx,
    rows: { id: string; qtyOnHand: Prisma.Decimal; alerted: boolean }[],
  ): Promise<void> {
    // Arrays rather than a VALUES list, so the SQL text is the same for any
    // number of rows and the prepared statement is reused.
    await tx.$executeRaw`
      UPDATE "ItemStock" AS s
      SET "qtyOnHand" = v.qty,
          "updatedAt" = (now() AT TIME ZONE 'UTC'),
          "lastAlertAt" = CASE WHEN v.alerted THEN (now() AT TIME ZONE 'UTC') ELSE s."lastAlertAt" END
      FROM unnest(
        ${rows.map((r) => r.id)}::uuid[],
        ${rows.map((r) => r.qtyOnHand.toFixed(3))}::numeric[],
        ${rows.map((r) => r.alerted)}::boolean[]
      ) AS v(id, qty, alerted)
      WHERE s."id" = v.id`;
  }

  findItem(id: string) {
    return this.prisma.inventoryItem.findUnique({
      where: { id },
      include: { unit: { select: { code: true } }, category: { select: { name: true } } },
    });
  }

  findItemBySku(sku: string) {
    return this.prisma.inventoryItem.findUnique({ where: { sku } });
  }

  countLedgerRowsForItem(itemId: string) {
    return this.prisma.stockTransaction.count({ where: { itemId } });
  }

  listItems(where: Prisma.InventoryItemWhereInput, skip: number, take: number) {
    return Promise.all([
      this.prisma.inventoryItem.findMany({
        where,
        skip,
        take,
        orderBy: [{ category: { name: 'asc' } }, { name: 'asc' }],
        include: { unit: { select: { code: true } }, category: { select: { name: true } } },
      }),
      this.prisma.inventoryItem.count({ where }),
    ]);
  }

  createItem(data: Prisma.InventoryItemUncheckedCreateInput) {
    return this.prisma.inventoryItem.create({ data });
  }

  updateItem(id: string, data: Prisma.InventoryItemUncheckedUpdateInput) {
    return this.prisma.inventoryItem.update({ where: { id }, data });
  }

  listStock(where: Prisma.ItemStockWhereInput, skip: number, take: number) {
    return Promise.all([
      this.prisma.itemStock.findMany({
        where,
        skip,
        take,
        orderBy: [{ item: { name: 'asc' } }],
        include: {
          item: {
            select: {
              id: true,
              sku: true,
              name: true,
              isActive: true,
              unit: { select: { code: true } },
              category: { select: { id: true, name: true } },
            },
          },
          outlet: { select: { id: true, code: true } },
        },
      }),
      this.prisma.itemStock.count({ where }),
    ]);
  }

  upsertReorderLevel(itemId: string, outletId: string, reorderLevel: Prisma.Decimal | null) {
    return this.prisma.itemStock.upsert({
      where: { itemId_outletId: { itemId, outletId } },
      update: { reorderLevel },
      create: { itemId, outletId, qtyOnHand: 0, reorderLevel },
    });
  }

  createTransactions(tx: Tx, data: Prisma.StockTransactionCreateManyInput[]) {
    return tx.stockTransaction.createManyAndReturn({ data });
  }

  createOutboxEvents(tx: Tx, data: Prisma.OutboxEventCreateManyInput[]) {
    return tx.outboxEvent.createMany({ data });
  }

  countOpeningOnDate(tx: Tx, itemId: string, outletId: string, businessDate: Date) {
    return tx.stockTransaction.count({
      where: { itemId, outletId, type: 'OPENING', businessDate },
    });
  }

  listTransactions(where: Prisma.StockTransactionWhereInput, skip: number, take: number) {
    return Promise.all([
      this.prisma.stockTransaction.findMany({
        where,
        skip,
        take,
        orderBy: [{ businessDate: 'desc' }, { createdAt: 'desc' }],
        include: {
          item: { select: { id: true, name: true, unit: { select: { code: true } } } },
          outlet: { select: { code: true } },
        },
      }),
      this.prisma.stockTransaction.count({ where }),
    ]);
  }
}
