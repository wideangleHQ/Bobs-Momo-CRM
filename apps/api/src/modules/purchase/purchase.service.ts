import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ERROR_CODES,
  paginate,
  toBusinessDate,
  type CreatePurchaseDto,
  type ListPurchasesQuery,
  type PriceHistoryQuery,
  type VoidPurchaseDto,
} from '@bobs-momo/shared';
import { DocumentNumberService } from '../../common/documents/document-number.service';
import { DomainError } from '../../common/errors/domain.error';
import { PrismaService } from '../../common/prisma/prisma.service';
import { narrowOutlets } from '../../common/types/request';
import type { AuthedUser, RequestScope } from '../../common/types/request';
import { InventoryService } from '../inventory/inventory.service';
import { assertTransition } from './purchase-request.service';
import { sizedTxOptions } from '../../common/prisma/transaction-options';

const { Decimal } = Prisma;

// A line more than this far from the last observed price is flagged, never
// blocked. A 29 percent jump in paneer is sometimes a typo and sometimes just
// August, and the server is not the right place to decide which.
const PRICE_WARNING_PCT = 25;

const PURCHASE_INCLUDE = {
  outlet: { select: { code: true } },
  vendor: { select: { id: true, name: true } },
  items: {
    include: {
      item: {
        select: {
          id: true,
          name: true,
          isActive: true,
          unit: { select: { code: true } },
        },
      },
    },
  },
} satisfies Prisma.PurchaseInclude;

export interface PriceWarning {
  itemId: string;
  name: string;
  unitPrice: string;
  lastUnitPrice: string;
  changePct: string;
}

@Injectable()
export class PurchaseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly documents: DocumentNumberService,
    private readonly inventory: InventoryService,
  ) {}

  async list(query: ListPurchasesQuery, scope: RequestScope) {
    const where: Prisma.PurchaseWhereInput = {
      outletId: { in: narrowOutlets(query.outletId, scope) },
      ...(query.vendorId ? { vendorId: query.vendorId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.from || query.to
        ? {
            purchaseDate: {
              ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
              ...(query.to ? { lte: new Date(`${query.to}T00:00:00.000Z`) } : {}),
            },
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.purchase.findMany({
        where,
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        orderBy: [{ purchaseDate: 'desc' }, { createdAt: 'desc' }],
        include: {
          outlet: { select: { code: true } },
          vendor: { select: { id: true, name: true } },
          _count: { select: { items: true } },
        },
      }),
      this.prisma.purchase.count({ where }),
    ]);

    return paginate(
      rows.map((p) => ({
        id: p.id,
        purchaseNo: p.purchaseNo,
        outletId: p.outletId,
        outletCode: p.outlet.code,
        vendorId: p.vendorId,
        vendorName: p.vendor.name,
        status: p.status,
        purchaseDate: p.purchaseDate.toISOString().slice(0, 10),
        invoiceNo: p.invoiceNo,
        lineCount: p._count.items,
        totalAmount: p.totalAmount.toFixed(2),
      })),
      total,
      query,
    );
  }

  async get(id: string, scope: RequestScope) {
    const purchase = await this.prisma.purchase.findUnique({
      where: { id },
      include: PURCHASE_INCLUDE,
    });
    if (!purchase || !scope.outletIds.includes(purchase.outletId)) throw this.notFound();
    return toPurchaseView(purchase);
  }

  async create(dto: CreatePurchaseDto, user: AuthedUser, scope: RequestScope) {
    if (!scope.outletIds.includes(dto.outletId)) throw DomainError.notFound();

    // Independent reads, all at once; the checks below still run in the order
    // they always did, so the first error a caller sees is unchanged.
    const itemIds = dto.lines.map((l) => l.itemId);
    const [vendor, request, outlet, itemRows, latestPrices] = await Promise.all([
      this.prisma.vendor.findUnique({ where: { id: dto.vendorId } }),
      dto.requestId
        ? this.prisma.purchaseRequest.findUnique({
            where: { id: dto.requestId },
          })
        : null,
      this.prisma.outlet.findUniqueOrThrow({
        where: { id: dto.outletId },
        select: { code: true },
      }),
      this.prisma.inventoryItem.findMany({
        where: { id: { in: itemIds } },
        select: {
          id: true,
          name: true,
          isActive: true,
          unit: { select: { code: true } },
        },
      }),
      this.latestPrices(itemIds),
    ]);
    if (!vendor) {
      throw new DomainError(
        HttpStatus.NOT_FOUND,
        ERROR_CODES.VENDOR_NOT_FOUND,
        'That vendor does not exist',
      );
    }
    if (!vendor.isActive) {
      throw new DomainError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ERROR_CODES.VENDOR_INACTIVE,
        `${vendor.name} is deactivated`,
      );
    }

    if (dto.requestId) {
      if (!request || request.outletId !== dto.outletId) {
        throw new DomainError(
          HttpStatus.NOT_FOUND,
          ERROR_CODES.PR_NOT_FOUND,
          'That request does not exist',
        );
      }
      assertTransition(request.status, 'FULFILLED');
    }

    // Every money field is computed here. Nothing is read from the body, so a
    // purchase whose total does not match its lines cannot exist.
    const lines = dto.lines.map((l) => {
      const quantity = new Decimal(l.quantity.toFixed(3));
      const unitPrice = new Decimal(l.unitPrice.toFixed(2));
      return { ...l, quantity, unitPrice, lineTotal: quantity.mul(unitPrice).toDecimalPlaces(2) };
    });
    const subtotal = lines.reduce((acc, l) => acc.plus(l.lineTotal), new Decimal(0));
    const hasLineTaxes = lines.some((l) => l.taxRate !== undefined && l.taxRate > 0);
    const computedLineTax = hasLineTaxes
      ? lines.reduce((acc, l) => {
          const rate = new Decimal(l.taxRate ?? 0).div(100);
          return acc.plus(l.lineTotal.mul(rate).toDecimalPlaces(2));
        }, new Decimal(0))
      : null;
    const taxAmount = computedLineTax !== null ? computedLineTax : new Decimal(dto.taxAmount.toFixed(2));
    const totalAmount = subtotal.plus(taxAmount);

    const priceWarnings = buildPriceWarnings(lines, latestPrices);
    const itemsById = new Map(itemRows.map((i) => [i.id, i]));
    const purchaseId = randomUUID();
    const lineIds = lines.map(() => randomUUID());

    // A fixed number of statements whatever the bill length: the stock moves
    // as one batch (lock, ledger, balances) instead of five statements a line.
    const created = await this.prisma.$transaction(async (tx) => {
      const purchaseNo = await this.documents.format(tx, 'PO', new Date().getUTCFullYear());

      // Through the inventory service, never around it, so the lock, the
      // balanceAfter computation and the reorder check stay in one place. It
      // runs before the purchase rows so an unknown or retired item is refused
      // by name, not by a foreign key failure on the line insert.
      const note = dto.note
        ? `${purchaseNo} from ${vendor.name} · ${dto.note}`
        : `${purchaseNo} from ${vendor.name}`;
      const moved = await this.inventory.applyTransactions(
        tx,
        lines.map((line) => ({
          itemId: line.itemId,
          outletId: dto.outletId,
          type: 'RECEIVED' as const,
          quantity: line.quantity,
          businessDate: dto.purchaseDate,
          sourceType: 'PURCHASE',
          sourceId: purchaseId,
          note,
        })),
        user.sub,
        itemsById,
      );
      const balances: Record<string, string> = Object.fromEntries(
        moved.map((m) => [m.itemId, m.balanceAfter]),
      );

      const purchase = await tx.purchase.create({
        data: {
          id: purchaseId,
          purchaseNo,
          outletId: dto.outletId,
          vendorId: dto.vendorId,
          requestId: dto.requestId ?? null,
          // RECORDED, not DRAFT. A purchase is entered from a paper bill in one
          // sitting, and a half-saved one that never received stock is a
          // reconciliation problem waiting to happen.
          status: 'RECORDED',
          invoiceNo: dto.invoiceNo ?? null,
          purchaseDate: new Date(`${dto.purchaseDate}T00:00:00.000Z`),
          subtotal,
          taxAmount,
          totalAmount,
          recordedById: user.sub,
        },
      });
      await tx.purchaseItem.createMany({
        data: lines.map((l, i) => ({
          id: lineIds[i],
          purchaseId,
          itemId: l.itemId,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          lineTotal: l.lineTotal,
        })),
      });

      await tx.itemPriceHistory.createMany({
        data: lines.map((l) => ({
          itemId: l.itemId,
          vendorId: dto.vendorId,
          unitPrice: l.unitPrice,
          // observedOn is the purchase date, not the entry timestamp. A bill
          // keyed in on Thursday for Tuesday's delivery is a Tuesday price.
          observedOn: new Date(`${dto.purchaseDate}T00:00:00.000Z`),
          purchaseId: purchase.id,
        })),
      });

      if (dto.requestId) {
        // Conditional, for the same reason as the void: assertTransition above
        // runs outside this transaction, so two purchases could both fulfil one
        // approved request and both receive the stock.
        const fulfilled = await tx.purchaseRequest.updateMany({
          where: { id: dto.requestId, status: 'APPROVED' },
          data: { status: 'FULFILLED' },
        });
        if (fulfilled.count === 0) {
          throw DomainError.conflict(
            ERROR_CODES.PR_INVALID_TRANSITION,
            'That request has already been fulfilled',
          );
        }
      }

      await tx.outboxEvent.create({
        data: {
          eventKey: 'PURCHASE_RECORDED',
          aggregateType: 'Purchase',
          aggregateId: purchase.id,
          payload: {
            purchaseNo,
            outletId: dto.outletId,
            vendorName: vendor.name,
            totalAmount: totalAmount.toFixed(2),
            recordedById: user.sub,
          },
        },
      });

      return { purchase, balances };
      // 11 statements at most now, whatever the line count. Kept for its 10 s
      // wait for a pooled connection, which the 2 s default lacks under load.
    }, sizedTxOptions(12));

    // Built from what was just written rather than re-read inside the
    // transaction. The purchase-batch e2e test holds it equal to GET.
    const view = toPurchaseView(
      {
        ...created.purchase,
        outlet,
        vendor: { id: vendor.id, name: vendor.name },
        items: lines.map((l, i) => ({
          id: lineIds[i]!,
          purchaseId,
          itemId: l.itemId,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          lineTotal: l.lineTotal,
          item: itemsById.get(l.itemId)!,
        })),
      },
      created.balances,
    );
    return {
      ...view,
      priceWarnings,
      requestFulfilled: Boolean(dto.requestId),
    };
  }

  async void(id: string, dto: VoidPurchaseDto, user: AuthedUser, scope: RequestScope) {
    const purchase = await this.prisma.purchase.findUnique({
      where: { id },
      include: PURCHASE_INCLUDE,
    });
    if (!purchase || !scope.outletIds.includes(purchase.outletId)) throw this.notFound();
    if (purchase.status !== 'RECORDED') {
      throw DomainError.conflict(
        ERROR_CODES.PURCHASE_ALREADY_VOIDED,
        `That purchase is already ${purchase.status.toLowerCase()}`,
      );
    }

    // One compensating ledger entry per line, moved as one batch.
    const voidedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Claim the void before doing any of the work. The check above is outside
      // the transaction, so two concurrent voids both passed it and both
      // applied compensating rows: stock came off twice, and because the ledger
      // still summed to qtyOnHand no consistency check could catch it. The
      // balance was simply wrong by the size of the bill.
      const claimed = await tx.purchase.updateMany({
        where: { id, status: 'RECORDED' },
        data: { status: 'VOIDED', voidedAt, voidReason: dto.reason },
      });
      if (claimed.count === 0) {
        throw DomainError.conflict(
          ERROR_CODES.PURCHASE_ALREADY_VOIDED,
          'That purchase has already been voided',
        );
      }

      // ADJUSTMENT rather than a negative RECEIVED, because ADJUSTMENT is the
      // one type allowed to drive the balance below zero. If the kitchen
      // already issued the stock, the balance going negative is the correct
      // outcome: it says the ledger believes the outlet used stock it never
      // received, which is exactly the discrepancy a manager needs to see.
      // toBusinessDate, not toISOString: between 04:00 and 05:30 IST the UTC
      // date is still yesterday while the trading day has rolled over, so the
      // reversal landed on the wrong day and both days' consumption reports
      // were off by this purchase.
      const businessDate = toBusinessDate();
      await this.inventory.applyTransactions(
        tx,
        purchase.items.map((line) => ({
          itemId: line.itemId,
          outletId: purchase.outletId,
          type: 'ADJUSTMENT' as const,
          signedQty: line.quantity.negated(),
          businessDate,
          reason: `Void of ${purchase.purchaseNo}: ${dto.reason}`,
          sourceType: 'PURCHASE_VOID',
          sourceId: purchase.id,
        })),
        user.sub,
        new Map(purchase.items.map((line) => [line.itemId, line.item])),
      );

      // ItemPriceHistory is deliberately untouched. A void usually means the
      // paperwork was wrong, not that the price observation was false, and
      // deleting observations whenever a bill is re-keyed would put holes in
      // exactly the series the owner bought this system for.
      // 7 statements at most now, whatever the line count; kept for the wait.
    }, sizedTxOptions(8));

    // The claim succeeded, so the row is the one read above with the three
    // fields the claim wrote; nothing else on a purchase changes after it is
    // recorded. Saves re-reading it inside the transaction.
    return toPurchaseView({
      ...purchase,
      status: 'VOIDED',
      voidedAt,
      voidReason: dto.reason,
    });
  }

  async priceHistory(query: PriceHistoryQuery) {
    const where: Prisma.ItemPriceHistoryWhereInput = {
      ...(query.itemId ? { itemId: query.itemId } : {}),
      ...(query.vendorId ? { vendorId: query.vendorId } : {}),
      ...(query.from || query.to
        ? {
            observedOn: {
              ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
              ...(query.to ? { lte: new Date(`${query.to}T00:00:00.000Z`) } : {}),
            },
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.itemPriceHistory.findMany({
        where,
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        orderBy: [{ observedOn: 'desc' }, { createdAt: 'desc' }],
        include: {
          item: { select: { id: true, name: true, unit: { select: { code: true } } } },
          vendor: { select: { id: true, name: true } },
        },
      }),
      this.prisma.itemPriceHistory.count({ where }),
    ]);

    return paginate(
      rows.map((r) => ({
        id: r.id,
        itemId: r.itemId,
        itemName: r.item.name,
        unitCode: r.item.unit.code,
        vendorId: r.vendorId,
        vendorName: r.vendor.name,
        unitPrice: r.unitPrice.toFixed(2),
        observedOn: r.observedOn.toISOString().slice(0, 10),
        purchaseId: r.purchaseId,
      })),
      total,
      query,
    );
  }

  private latestPrices(itemIds: string[]) {
    // One query for the whole bill. This used to run a findFirst per line, so a
    // twelve line vegetable bill cost twelve sequential round trips before the
    // transaction even opened, on the slowest screen the purchase manager uses.
    // distinct plus orderBy gives the same latest-per-item the loop hand-rolled.
    return this.prisma.itemPriceHistory.findMany({
      where: { itemId: { in: itemIds } },
      distinct: ['itemId'],
      orderBy: [{ observedOn: 'desc' }, { createdAt: 'desc' }],
      include: { item: { select: { name: true } } },
    });
  }

  private notFound(): DomainError {
    return new DomainError(
      HttpStatus.NOT_FOUND,
      ERROR_CODES.PURCHASE_NOT_FOUND,
      'That purchase does not exist',
    );
  }
}

function buildPriceWarnings(
  lines: { itemId: string; unitPrice: Prisma.Decimal }[],
  latest: { itemId: string; unitPrice: Prisma.Decimal; item: { name: string } }[],
): PriceWarning[] {
  const byItem = new Map(latest.map((row) => [row.itemId, row]));

  const warnings: PriceWarning[] = [];
  for (const line of lines) {
    const last = byItem.get(line.itemId);
    // No prior observation means no comparison. Reporting "0 percent change"
    // for an item first bought today is a lie a manager would act on.
    if (!last || last.unitPrice.isZero()) continue;

    const changePct = line.unitPrice.minus(last.unitPrice).div(last.unitPrice).mul(100);
    if (changePct.abs().gte(PRICE_WARNING_PCT)) {
      warnings.push({
        itemId: line.itemId,
        name: last.item.name,
        unitPrice: line.unitPrice.toFixed(2),
        lastUnitPrice: last.unitPrice.toFixed(2),
        changePct: changePct.toFixed(1),
      });
    }
  }
  return warnings;
}

type PurchaseRow = Prisma.PurchaseGetPayload<{ include: typeof PURCHASE_INCLUDE }>;

function toPurchaseView(p: PurchaseRow, balances: Record<string, string> = {}) {
  return {
    id: p.id,
    purchaseNo: p.purchaseNo,
    status: p.status,
    outletId: p.outletId,
    outletCode: p.outlet.code,
    vendorId: p.vendorId,
    vendorName: p.vendor.name,
    requestId: p.requestId,
    purchaseDate: p.purchaseDate.toISOString().slice(0, 10),
    invoiceNo: p.invoiceNo,
    subtotal: p.subtotal.toFixed(2),
    taxAmount: p.taxAmount.toFixed(2),
    totalAmount: p.totalAmount.toFixed(2),
    lines: p.items.map((l) => ({
      id: l.id,
      itemId: l.itemId,
      name: l.item.name,
      unitCode: l.item.unit.code,
      quantity: l.quantity.toFixed(3),
      unitPrice: l.unitPrice.toFixed(2),
      lineTotal: l.lineTotal.toFixed(2),
      balanceAfter: balances[l.itemId] ?? null,
    })),
    voidedAt: p.voidedAt?.toISOString() ?? null,
    voidReason: p.voidReason,
    recordedById: p.recordedById,
    createdAt: p.createdAt.toISOString(),
  };
}
