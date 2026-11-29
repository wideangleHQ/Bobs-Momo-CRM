import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ERROR_CODES,
  paginate,
  type BulkShiftDto,
  type CreateShiftDto,
  type ListShiftsQuery,
} from '@bobs-momo/shared';
import { DomainError } from '../../common/errors/domain.error';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { AuthedUser, RequestScope } from '../../common/types/request';
import { narrowOutlets as narrow } from '../../common/types/request';
import { sizedTxOptions } from '../../common/prisma/transaction-options';

// Times come in as HH:MM in IST and are stored as absolute instants. A shift
// ending at or before it starts is treated as crossing midnight, so 22:00 to
// 06:00 is an eight hour night shift rather than a validation error.
const IST_OFFSET_MINS = 330;

@Injectable()
export class ShiftsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: ListShiftsQuery, scope: RequestScope) {
    const where: Prisma.ShiftWhereInput = {
      outletId: { in: narrow(query.outletId, scope) },
      ...(scope.selfEmployeeId
        ? { employeeId: scope.selfEmployeeId }
        : query.employeeId
          ? { employeeId: query.employeeId }
          : {}),
      ...(query.from || query.to
        ? {
            shiftDate: {
              ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
              ...(query.to ? { lte: new Date(`${query.to}T00:00:00.000Z`) } : {}),
            },
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.shift.findMany({
        where,
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        orderBy: [{ shiftDate: 'asc' }, { startsAt: 'asc' }],
        include: { employee: { select: { id: true, fullName: true, employeeCode: true } } },
      }),
      this.prisma.shift.count({ where }),
    ]);

    return paginate(rows.map(toView), total, query);
  }

  async create(dto: CreateShiftDto, user: AuthedUser, scope: RequestScope) {
    // A roster of one, so a single shift and a bulk roster for the same person
    // queue behind the same lock instead of both passing the overlap check.
    const [shift] = await this.prisma.$transaction(
      (tx) => this.createShifts(tx, [dto], user, scope),
      sizedTxOptions(5),
    );
    return toView(shift!);
  }

  /** Bulk is all-or-nothing: a roster half applied is worse than none applied. */
  async bulk(dto: BulkShiftDto, user: AuthedUser, scope: RequestScope) {
    // Five statements whatever the roster size; kept for its 10 s wait for a
    // pooled connection.
    const created = await this.prisma.$transaction(
      (tx) => this.createShifts(tx, dto.shifts, user, scope),
      sizedTxOptions(5),
    );
    return { created: created.length, shifts: created.map(toView) };
  }

  async remove(id: string, scope: RequestScope) {
    const shift = await this.prisma.shift.findUnique({ where: { id } });
    if (!shift || !scope.outletIds.includes(shift.outletId)) {
      throw new DomainError(
        HttpStatus.NOT_FOUND,
        ERROR_CODES.SHIFT_NOT_FOUND,
        'That shift does not exist',
      );
    }
    // Cancelled, not deleted: attendance for the day was judged against it.
    await this.prisma.shift.update({ where: { id }, data: { status: 'CANCELLED' } });
    return { id, status: 'CANCELLED' as const };
  }

  /**
   * Validates and inserts a roster in a fixed number of statements: lock the
   * employees, read their scheduled shifts, insert. The checks run per shift in
   * roster order exactly as the one-at-a-time version did, so the first bad
   * shift still decides the error, and a shift is checked against existing
   * shifts and every earlier shift in the same roster.
   */
  private async createShifts(
    tx: Prisma.TransactionClient,
    dtos: CreateShiftDto[],
    user: AuthedUser,
    scope: RequestScope,
  ) {
    // FOR NO KEY UPDATE, in id order: two rosters naming the same person queue
    // here, so the second sees the first's shifts in its overlap read. It does
    // not block attendance punches or anything else that only references the
    // employee row; it only waits for other writers of the same rows.
    const employeeIds = [...new Set(dtos.map((d) => d.employeeId))].sort();
    const employees = new Map(
      (
        await tx.$queryRaw<EmployeeRow[]>`
          SELECT "id", "outletId", "fullName", "employeeCode" FROM "Employee"
          WHERE "id" = ANY(${employeeIds}::uuid[])
          ORDER BY "id"
          FOR NO KEY UPDATE`
      ).map((e) => [e.id, e]),
    );

    const planned = dtos.map((dto) => {
      const startsAt = istInstant(dto.shiftDate, dto.startsAt);
      let endsAt = istInstant(dto.shiftDate, dto.endsAt);
      if (endsAt <= startsAt) endsAt = new Date(endsAt.getTime() + 24 * 60 * 60 * 1000);
      return { dto, startsAt, endsAt, id: randomUUID() };
    });
    const existing = await tx.shift.findMany({
      where: {
        employeeId: { in: employeeIds },
        status: 'SCHEDULED',
        startsAt: { lt: new Date(Math.max(...planned.map((p) => p.endsAt.getTime()))) },
        endsAt: { gt: new Date(Math.min(...planned.map((p) => p.startsAt.getTime()))) },
      },
      select: { id: true, employeeId: true, startsAt: true, endsAt: true },
    });

    const accepted: { id: string; employeeId: string; startsAt: Date; endsAt: Date }[] = [];
    for (const { dto, startsAt, endsAt, id } of planned) {
      if (!scope.outletIds.includes(dto.outletId)) throw DomainError.notFound();

      const employee = employees.get(dto.employeeId);
      if (!employee || !scope.outletIds.includes(employee.outletId)) {
        throw new DomainError(
          HttpStatus.NOT_FOUND,
          ERROR_CODES.EMPLOYEE_NOT_FOUND,
          'That employee does not exist',
        );
      }

      // Half-open interval: a 14:00 to 22:00 shift does not clash with 22:00 to
      // 06:00, which is exactly how a real handover works.
      const clash = [...existing, ...accepted].find(
        (s) => s.employeeId === dto.employeeId && s.startsAt < endsAt && s.endsAt > startsAt,
      );
      if (clash) {
        throw DomainError.conflict(
          ERROR_CODES.SHIFT_OVERLAP,
          `${employee.fullName} already has a shift that overlaps this one`,
          { existingShiftId: clash.id },
        );
      }
      accepted.push({ id, employeeId: dto.employeeId, startsAt, endsAt });
    }

    const rows = await tx.shift.createManyAndReturn({
      data: planned.map(({ dto, startsAt, endsAt, id }) => ({
        id,
        employeeId: dto.employeeId,
        outletId: dto.outletId,
        shiftDate: new Date(`${dto.shiftDate}T00:00:00.000Z`),
        startsAt,
        endsAt,
        note: dto.note ?? null,
        createdById: user.sub,
      })),
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    // Roster order, with the employee fields the response has always carried.
    return planned.map(({ id, dto }) => {
      const e = employees.get(dto.employeeId)!;
      return {
        ...byId.get(id)!,
        employee: { id: e.id, fullName: e.fullName, employeeCode: e.employeeCode },
      };
    });
  }
}

function istInstant(date: string, hhmm: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  const utcMs = Date.parse(`${date}T00:00:00.000Z`);
  return new Date(utcMs + ((h ?? 0) * 60 + (m ?? 0) - IST_OFFSET_MINS) * 60_000);
}

interface EmployeeRow {
  id: string;
  outletId: string;
  fullName: string;
  employeeCode: string;
}

type ShiftRow = Prisma.ShiftGetPayload<{
  include: { employee: { select: { id: true; fullName: true; employeeCode: true } } };
}>;

function toView(s: ShiftRow) {
  return {
    id: s.id,
    employeeId: s.employeeId,
    employeeName: s.employee.fullName,
    employeeCode: s.employee.employeeCode,
    outletId: s.outletId,
    shiftDate: s.shiftDate.toISOString().slice(0, 10),
    startsAt: s.startsAt.toISOString(),
    endsAt: s.endsAt.toISOString(),
    status: s.status,
    note: s.note,
  };
}
