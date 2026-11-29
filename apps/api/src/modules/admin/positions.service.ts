import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ERROR_CODES,
  type PositionDto,
  type PositionPermissionsDto,
  type UpdatePositionDto,
} from '@bobs-momo/shared';
import { AccessService } from '../../common/access/access.service';
import { DomainError } from '../../common/errors/domain.error';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ADMIN_TX_OPTIONS, writeAudit, type Actor } from './audit-writer';

const POSITION_SELECT = {
  id: true,
  name: true,
  description: true,
  status: true,
  everAssigned: true,
  version: true,
  createdAt: true,
  updatedAt: true,
  permissions: { select: { permissionKey: true } },
  _count: { select: { holders: true } },
} satisfies Prisma.PositionSelect;

type PositionRow = Prisma.PositionGetPayload<{ select: typeof POSITION_SELECT }>;

function toView(p: PositionRow) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    status: p.status,
    version: p.version,
    holderCount: p._count.holders,
    /** A position that was ever held can be archived but not deleted. */
    deletable: !p.everAssigned,
    permissions: p.permissions.map((k) => k.permissionKey).sort(),
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

const nameKey = (name: string): string => name.trim().toLowerCase();

/**
 * Business positions (Amendment 1.3). Owner/Admin only. A change to a baseline,
 * or archiving, changes what every holder may do, so each holder's access
 * version is bumped in the same transaction.
 */
@Injectable()
export class PositionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
  ) {}

  async list() {
    const rows = await this.prisma.position.findMany({
      select: POSITION_SELECT,
      orderBy: [{ status: 'asc' }, { name: 'asc' }],
    });
    return rows.map(toView);
  }

  async get(id: string) {
    const row = await this.prisma.position.findUnique({
      where: { id },
      select: {
        ...POSITION_SELECT,
        holders: {
          select: { user: { select: { id: true, username: true, status: true } } },
          orderBy: { user: { username: 'asc' } },
        },
      },
    });
    if (!row) throw notFound();
    return { ...toView(row), holders: row.holders.map((h) => h.user) };
  }

  async create(dto: PositionDto, actor: Actor) {
    const id = await this.tx(async (tx) => {
      const p = await tx.position.create({
        data: {
          name: dto.name,
          nameKey: nameKey(dto.name),
          description: dto.description ?? null,
          createdById: actor.user.sub,
        },
      });
      await writeAudit(tx, actor, {
        action: 'access.position.create',
        entityType: 'Position',
        entityId: p.id,
        after: { name: p.name, description: p.description },
      });
      return p.id;
    });
    return this.get(id);
  }

  async update(id: string, dto: UpdatePositionDto, actor: Actor) {
    const before = await this.load(id);
    await this.tx(async (tx) => {
      await this.lock(tx, id, dto.version);
      await tx.position.update({
        where: { id },
        data: { name: dto.name, nameKey: nameKey(dto.name), description: dto.description ?? null },
      });
      await writeAudit(tx, actor, {
        action: 'access.position.update',
        entityType: 'Position',
        entityId: id,
        before: { name: before.name, description: before.description },
        after: { name: dto.name, description: dto.description ?? null },
      });
    });
    // A name only labels; holders' permissions are unchanged.
    return this.get(id);
  }

  async setPermissions(id: string, dto: PositionPermissionsDto, actor: Actor) {
    const before = await this.load(id);
    const keys = [...new Set(dto.keys)].sort();
    const old = before.permissions.map((k) => k.permissionKey).sort();
    const holders = await this.holderIds(id);

    await this.tx(async (tx) => {
      await this.lock(tx, id, dto.version);
      await tx.positionPermission.deleteMany({ where: { positionId: id } });
      if (keys.length > 0) {
        await tx.positionPermission.createMany({ data: keys.map((permissionKey) => ({ positionId: id, permissionKey })) });
      }
      await this.access.bump(tx, holders);
      await writeAudit(tx, actor, {
        action: 'access.position.permissions.update',
        entityType: 'Position',
        entityId: id,
        before: { name: before.name, keys: old },
        after: {
          name: before.name,
          added: keys.filter((k) => !old.includes(k)),
          removed: old.filter((k) => !keys.includes(k)),
          holderCount: holders.length,
        },
      });
    });
    await this.access.forget(holders);
    return this.get(id);
  }

  async setStatus(id: string, status: 'ACTIVE' | 'ARCHIVED', actor: Actor) {
    const before = await this.load(id);
    if (before.status === status) {
      throw DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, `The position is already ${status.toLowerCase()}`);
    }
    const holders = await this.holderIds(id);
    await this.tx(async (tx) => {
      await tx.position.update({ where: { id }, data: { status, version: { increment: 1 } } });
      // An archived position contributes nothing to its holders (P-03: allowed
      // with holders, who are listed in the confirmation).
      await this.access.bump(tx, holders);
      await writeAudit(tx, actor, {
        action: status === 'ARCHIVED' ? 'access.position.archive' : 'access.position.reactivate',
        entityType: 'Position',
        entityId: id,
        before: { name: before.name, status: before.status },
        after: { status, holderCount: holders.length },
      });
    });
    await this.access.forget(holders);
    return this.get(id);
  }

  async remove(id: string, actor: Actor) {
    const before = await this.load(id);
    if (before.everAssigned) {
      throw DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, 'This position has been used. Archive it instead.');
    }
    await this.tx(async (tx) => {
      await tx.position.delete({ where: { id } });
      await writeAudit(tx, actor, {
        action: 'access.position.delete',
        entityType: 'Position',
        entityId: id,
        before: { name: before.name, keys: before.permissions.map((k) => k.permissionKey) },
      });
    });
    return { id, deleted: true };
  }

  // ---- internals ----------------------------------------------------------

  private async lock(tx: Prisma.TransactionClient, id: string, version: number): Promise<void> {
    const res = await tx.position.updateMany({ where: { id, version }, data: { version: { increment: 1 } } });
    if (res.count === 0) {
      throw DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, 'This was changed by someone else. Reload to see the latest.');
    }
  }

  private async holderIds(positionId: string): Promise<string[]> {
    const rows = await this.prisma.userPosition.findMany({ where: { positionId }, select: { userId: true } });
    return rows.map((r) => r.userId);
  }

  private async load(id: string) {
    const row = await this.prisma.position.findUnique({
      where: { id },
      include: { permissions: { select: { permissionKey: true } } },
    });
    if (!row) throw notFound();
    return row;
  }

  private async tx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(fn, ADMIN_TX_OPTIONS);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, 'A position with that name already exists');
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
        throw DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, 'This position is still held. Archive it instead.');
      }
      throw err;
    }
  }
}

function notFound(): DomainError {
  return new DomainError(HttpStatus.NOT_FOUND, ERROR_CODES.COMMON_NOT_FOUND, 'That position does not exist');
}
