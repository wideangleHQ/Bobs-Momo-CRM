import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  ACCESS_MODULES,
  ADMIN_ERRORS,
  EMPLOYEE_USERNAME_PATTERN,
  ERROR_CODES,
  paginate,
  type AccessConfigInput,
  type AccessModule,
  type CreateDashboardUserDto,
  type DisableUserDto,
  type ListUsersQuery,
  type UpdateUserAccessDto,
  type UpdateUserDto,
} from '@bobs-momo/shared';
import { AccessService } from '../../common/access/access.service';
import { explainAccess, type AccessInput } from '../../common/access/resolve';
import { DomainError } from '../../common/errors/domain.error';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PasswordService } from '../auth/password.service';
import { ADMIN_TX_OPTIONS, preloadActorLabel, writeAudit, type Actor } from './audit-writer';

const USER_INCLUDE = {
  employee: { select: { id: true, fullName: true } },
  positions: { select: { position: { select: { id: true, name: true, status: true } } } },
} satisfies Prisma.UserInclude;

type UserRow = Prisma.UserGetPayload<{ include: typeof USER_INCLUDE }>;

/**
 * The only place a User row becomes a response. passwordHash is dropped here
 * and there is no other path out of this service, so no admin response can
 * carry it.
 */
function toView(u: UserRow) {
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    status: u.status,
    systemRole: u.systemRole,
    /** Legacy nine-role key, shown until the account is moved to positions. */
    roleKey: u.roleKey,
    accessManaged: u.accessManaged,
    version: u.accessVersion,
    positions: u.positions.map((p) => ({ id: p.position.id, name: p.position.name, status: p.position.status })),
    mustReset: u.mustReset,
    lockedUntil: u.lockedUntil?.toISOString() ?? null,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    employeeId: u.employee?.id ?? null,
    fullName: u.employee?.fullName ?? null,
    createdAt: u.createdAt.toISOString(),
  };
}

export type UserView = ReturnType<typeof toView>;

/** What the database holds for a user's access, in the shape the screens edit. */
export interface StoredAccess {
  positionIds: string[];
  overrides: Record<string, 'GRANT' | 'DENY'>;
  outletAccess: Array<{ module: AccessModule; allOutlets: boolean; outletIds: string[] }>;
}

/**
 * User Management (Amendment 1.3). Every endpoint here is Owner/Admin only:
 * the permission keys it uses are SYSTEM_ONLY and cannot be granted.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly access: AccessService,
  ) {}

  async list(query: ListUsersQuery) {
    const where: Prisma.UserWhereInput = {
      ...(query.roleKey ? { roleKey: query.roleKey } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
            OR: [
              { username: { contains: query.search, mode: 'insensitive' } },
              { email: { contains: query.search, mode: 'insensitive' } },
              { employee: { fullName: { contains: query.search, mode: 'insensitive' } } },
              { positions: { some: { position: { name: { contains: query.search, mode: 'insensitive' } } } } },
            ],
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        orderBy: [{ status: 'asc' }, { username: 'asc' }],
        include: USER_INCLUDE,
      }),
      this.prisma.user.count({ where }),
    ]);

    return paginate(rows.map(toView), total, query);
  }

  async get(id: string): Promise<UserView> {
    return toView(await this.load(id));
  }

  /**
   * The account is created with the temporary password typed by Owner/Admin,
   * must-change set, and its positions, overrides and module outlet access, in
   * one transaction. The password is not echoed back: the person who typed it
   * already has it.
   */
  async create(dto: CreateDashboardUserDto, actor: Actor) {
    if (EMPLOYEE_USERNAME_PATTERN.test(dto.username)) {
      throw new DomainError(
        HttpStatus.BAD_REQUEST,
        ERROR_CODES.COMMON_VALIDATION_FAILED,
        'BMEMP usernames are reserved for employee accounts',
        { fieldErrors: { username: ['BMEMP usernames are reserved for employee accounts'] } },
      );
    }
    // Everything that is not a write happens before the transaction opens:
    // validation, the argon2 hash (tens of milliseconds of CPU) and the audit
    // label read. Inside it there are only inserts, a fixed number of them.
    const validated = await this.validateAccess(dto.access);
    const passwordHash = await this.passwords.hash(dto.temporaryPassword);
    await preloadActorLabel(this.prisma, actor);

    const id = await this.tx(async (tx) => {
      const user = await tx.user.create({
        data: {
          username: dto.username,
          passwordHash,
          roleKey: null,
          accessManaged: true,
          mustReset: true,
          createdById: actor.user.sub,
        },
      });
      await this.writeAccess(tx, user.id, dto.access, actor);
      await writeAudit(tx, actor, {
        action: 'access.user.create',
        entityType: 'User',
        entityId: user.id,
        after: { username: user.username, ...describeAccess(dto.access, validated.positionNames) },
      });
      return user.id;
    });

    return this.get(id);
  }

  async update(id: string, dto: UpdateUserDto, actor: Actor) {
    const before = await this.load(id);
    await this.assertMayManage(before, actor, 'edit');
    if (before.systemRole === 'OWNER' && dto.username !== undefined && dto.username !== before.username) {
      // The Owner's username changes only through the recovery procedure.
      await this.refuse(actor, id, 'access.user.update.username');
    }
    if (
      dto.username !== undefined &&
      dto.username !== before.username &&
      EMPLOYEE_USERNAME_PATTERN.test(before.username)
    ) {
      // A generated employee username is an identifier, not a label.
      throw DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, 'A generated employee username cannot be changed');
    }

    await this.tx(async (tx) => {
      const after = await tx.user.update({
        where: { id },
        data: {
          ...(dto.username === undefined ? {} : { username: dto.username }),
          ...(dto.email === undefined ? {} : { email: dto.email ?? null }),
        },
      });
      await writeAudit(tx, actor, {
        action: 'access.user.update',
        entityType: 'User',
        entityId: id,
        before: { username: before.username, email: before.email },
        after: { username: after.username, email: after.email },
      });
    });

    return this.get(id);
  }

  async disable(id: string, dto: DisableUserDto, actor: Actor) {
    const user = await this.load(id);
    if (id === actor.user.sub) throw selfBlocked('disable');
    await this.assertMayManage(user, actor, 'disable');
    if (user.systemRole === 'OWNER') await this.refuse(actor, id, 'access.user.disable');
    if (user.status === 'DISABLED') {
      throw DomainError.conflict(ADMIN_ERRORS.ADMIN_USER_ALREADY_DISABLED, 'That login is already disabled');
    }

    await this.tx(async (tx) => {
      await tx.user.update({ where: { id }, data: { status: 'DISABLED' } });
      // Refresh tokens revoked and the version bumped in the same transaction:
      // the next request with the old access token is refused.
      await revokeSessions(tx, id);
      await this.access.bump(tx, [id]);
      await writeAudit(tx, actor, {
        action: 'access.user.disable',
        entityType: 'User',
        entityId: id,
        before: { status: user.status },
        after: { status: 'DISABLED', reason: dto.reason },
      });
    });
    await this.access.forget([id]);
    return this.get(id);
  }

  async reactivate(id: string, dto: DisableUserDto, actor: Actor) {
    const user = await this.load(id);
    await this.assertMayManage(user, actor, 'reactivate');
    if (user.status === 'ACTIVE') {
      throw DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, 'That login is already active');
    }
    if (user.accessManaged && !user.systemRole) {
      // Configuration is kept while disabled; its positions must still be
      // valid today. An outlet disabled meanwhile does not block it: disabled
      // outlets are out of every scope at request time anyway.
      await this.validateAccess(await this.storedAccess(id), { allowEmpty: false, checkOutlets: false });
    }

    await this.tx(async (tx) => {
      await tx.user.update({ where: { id }, data: { status: 'ACTIVE', failedLogins: 0, lockedUntil: null } });
      await this.access.bump(tx, [id]);
      await writeAudit(tx, actor, {
        action: 'access.user.reactivate',
        entityType: 'User',
        entityId: id,
        before: { status: user.status },
        after: { status: 'ACTIVE', reason: dto.reason },
      });
    });
    await this.access.forget([id]);
    return this.get(id);
  }

  /** Positions, overrides and module outlet access, with each permission explained. */
  async accessOf(id: string) {
    const user = await this.load(id);
    const explained = await this.access.explain(id);
    if (!explained) throw notFound();
    return {
      user: toView(user),
      fullAccess: explained.permissions.every((p) => p.source === 'SYSTEM'),
      access: await this.storedAccess(id),
      permissions: explained.permissions,
    };
  }

  /**
   * Replaces positions, overrides and module outlet access together. `version`
   * must match: two administrators saving the same user cannot overwrite each
   * other silently.
   */
  async setAccess(id: string, dto: UpdateUserAccessDto, actor: Actor) {
    const user = await this.load(id);
    await this.assertMayManage(user, actor, 'change the access of');
    if (user.systemRole) {
      throw DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, 'Owner and Admin always have full access');
    }
    if (id === actor.user.sub) throw selfBlocked('change the access of');
    const validated = await this.validateAccess(dto.access);
    const before = await this.storedAccess(id);
    const names = await this.positionNames(this.prisma, before.positionIds);
    await preloadActorLabel(this.prisma, actor);

    await this.tx(async (tx) => {
      // Optimistic lock and version bump in one statement.
      const bumped = await tx.user.updateMany({
        where: { id, accessVersion: dto.version },
        data: { accessVersion: { increment: 1 }, accessManaged: true },
      });
      if (bumped.count === 0) throw staleVersion();

      await tx.userPosition.deleteMany({ where: { userId: id } });
      await tx.userPermissionOverride.deleteMany({ where: { userId: id } });
      await tx.userModuleOutlet.deleteMany({ where: { userId: id } });
      await tx.userModuleAccess.deleteMany({ where: { userId: id } });
      await this.writeAccess(tx, id, dto.access, actor);

      const b = describeAccess(before, names);
      const a = describeAccess(dto.access, validated.positionNames);
      const facets: Array<[string, keyof typeof a]> = [
        ['access.user.positions.update', 'positions'],
        ['access.user.overrides.update', 'overrides'],
        ['access.user.outlet_scope.update', 'outletAccess'],
      ];
      for (const [action, facet] of facets) {
        if (JSON.stringify(b[facet]) === JSON.stringify(a[facet])) continue;
        await writeAudit(tx, actor, {
          action,
          entityType: 'User',
          entityId: id,
          before: { [facet]: b[facet] } as Prisma.InputJsonValue,
          after: { [facet]: a[facet] } as Prisma.InputJsonValue,
        });
      }
    });
    await this.access.forget([id]);
    return this.accessOf(id);
  }

  /** Explains a configuration without saving it, for the summary step. */
  async preview(config: AccessConfigInput) {
    await this.validateAccess(config, { allowEmpty: true });
    const positions = await this.prisma.position.findMany({
      where: { id: { in: config.positionIds } },
      select: { id: true, name: true, status: true, permissions: { select: { permissionKey: true } } },
    });
    const input: AccessInput = {
      systemRole: null,
      roleKey: null,
      accessManaged: true,
      legacyOutletIds: [],
      positions: positions.map((p) => ({
        id: p.id,
        name: p.name,
        status: p.status,
        keys: p.permissions.map((k) => k.permissionKey),
      })),
      overrides: Object.entries(config.overrides).map(([key, effect]) => ({ key, effect })),
      moduleAccess: config.outletAccess,
    };
    return { permissions: explainAccess(input) };
  }

  // ---- internals ----------------------------------------------------------

  /**
   * At most five statements whatever the configuration: one insert per table,
   * never one per module or per outlet.
   */
  private async writeAccess(tx: Prisma.TransactionClient, userId: string, config: AccessConfigInput, actor: Actor) {
    if (config.positionIds.length > 0) {
      await tx.userPosition.createMany({
        data: config.positionIds.map((positionId) => ({ userId, positionId, assignedById: actor.user.sub })),
      });
      await tx.position.updateMany({ where: { id: { in: config.positionIds } }, data: { everAssigned: true } });
    }
    const overrides = Object.entries(config.overrides);
    if (overrides.length > 0) {
      await tx.userPermissionOverride.createMany({
        data: overrides.map(([permissionKey, effect]) => ({ userId, permissionKey, effect, setById: actor.user.sub })),
      });
    }
    // The request schema already refuses a module listed twice; the Map is the
    // last line, so a duplicate can never become a primary key violation.
    const modules = [...new Map(config.outletAccess.map((m) => [m.module, m])).values()];
    if (modules.length > 0) {
      await tx.userModuleAccess.createMany({
        data: modules.map((m) => ({ userId, module: m.module, allOutlets: m.allOutlets })),
      });
    }
    const outlets = modules.flatMap((m) =>
      m.allOutlets ? [] : [...new Set(m.outletIds)].map((outletId) => ({ userId, module: m.module, outletId })),
    );
    if (outlets.length > 0) await tx.userModuleOutlet.createMany({ data: outlets });
  }

  /**
   * Refuses a configuration that names an unknown or archived position or an
   * unknown or disabled outlet, and (P-08) one that gives nothing at all.
   * Permission keys are already checked by the request schema.
   */
  private async validateAccess(
    config: AccessConfigInput | StoredAccess,
    opts: { allowEmpty?: boolean; checkOutlets?: boolean } = {},
  ): Promise<{ positionNames: Map<string, string> }> {
    const ids = [...new Set(config.positionIds)];
    const positions = await this.prisma.position.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, status: true },
    });
    const bad = ids.filter((id) => !positions.some((p) => p.id === id && p.status === 'ACTIVE'));
    if (bad.length > 0) throw invalid('positionIds', 'A selected position does not exist or is archived');

    const outletIds = [...new Set(config.outletAccess.flatMap((m) => (m.allOutlets ? [] : m.outletIds)))];
    if (outletIds.length > 0 && opts.checkOutlets !== false) {
      const found = await this.prisma.outlet.count({ where: { id: { in: outletIds }, isActive: true } });
      if (found !== outletIds.length) throw invalid('outletAccess', 'A selected outlet does not exist or is disabled');
    }
    if (config.outletAccess.some((m) => !ACCESS_MODULES.includes(m.module))) {
      throw invalid('outletAccess', 'Unknown module');
    }

    const grants = Object.values(config.overrides).filter((e) => e === 'GRANT').length;
    if (!opts.allowEmpty && ids.length === 0 && grants === 0) {
      throw invalid('positionIds', 'Give the user at least one position or one granted permission');
    }
    return { positionNames: new Map(positions.map((p) => [p.id, p.name])) };
  }

  private async storedAccess(userId: string): Promise<StoredAccess> {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        positions: { select: { positionId: true } },
        overrides: { select: { permissionKey: true, effect: true } },
        moduleAccess: { select: { module: true, allOutlets: true } },
        moduleOutlets: { select: { module: true, outletId: true } },
      },
    });
    if (!u) throw notFound();
    return {
      positionIds: u.positions.map((p) => p.positionId),
      overrides: Object.fromEntries(u.overrides.map((o) => [o.permissionKey, o.effect])),
      outletAccess: u.moduleAccess.map((m) => ({
        module: m.module as AccessModule,
        allOutlets: m.allOutlets,
        outletIds: u.moduleOutlets.filter((o) => o.module === m.module).map((o) => o.outletId),
      })),
    };
  }

  private async positionNames(db: Prisma.TransactionClient, ids: string[]): Promise<Map<string, string>> {
    const rows = await db.position.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /**
   * Admin cannot manage the Owner or another Admin; only the Owner manages an
   * Admin account. Everyone with access to these endpoints may manage
   * ordinary accounts.
   */
  private async assertMayManage(target: UserRow, actor: Actor, what: string): Promise<void> {
    if (target.id === actor.user.sub) return;
    if (target.systemRole === 'OWNER' && actor.user.systemRole !== 'OWNER') {
      await this.refuse(actor, target.id, `${what} the Owner`);
    }
    if (target.systemRole === 'ADMIN' && actor.user.systemRole !== 'OWNER') {
      await this.refuse(actor, target.id, `${what} an Admin account`);
    }
  }

  private async refuse(actor: Actor, targetId: string, attempted: string): Promise<never> {
    await this.prisma.$transaction((tx) =>
      writeAudit(tx, actor, {
        action: 'access.protected.refused',
        entityType: 'User',
        entityId: targetId,
        after: { attempted },
      }),
    );
    throw new DomainError(HttpStatus.FORBIDDEN, ERROR_CODES.COMMON_FORBIDDEN, 'This account is protected');
  }

  private async load(id: string): Promise<UserRow> {
    const user = await this.prisma.user.findUnique({ where: { id }, include: USER_INCLUDE });
    if (!user) throw notFound();
    return user;
  }

  private async tx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(fn, ADMIN_TX_OPTIONS);
    } catch (err) {
      throw translate(err);
    }
  }
}

/** Plain, name-bearing description for audit rows. Never a password. */
function describeAccess(config: AccessConfigInput | StoredAccess, names: Map<string, string>) {
  return {
    positions: config.positionIds.map((id) => ({ id, name: names.get(id) ?? id })).sort((a, b) => a.id.localeCompare(b.id)),
    overrides: Object.fromEntries(Object.entries(config.overrides).sort(([a], [b]) => a.localeCompare(b))),
    outletAccess: [...config.outletAccess]
      .map((m) => ({ module: m.module, allOutlets: m.allOutlets, outletIds: m.allOutlets ? [] : [...m.outletIds].sort() }))
      .sort((a, b) => a.module.localeCompare(b.module)),
  };
}

async function revokeSessions(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}

function notFound(): DomainError {
  return new DomainError(HttpStatus.NOT_FOUND, ADMIN_ERRORS.ADMIN_USER_NOT_FOUND, 'That user does not exist');
}

function staleVersion(): DomainError {
  return DomainError.conflict(ERROR_CODES.COMMON_CONFLICT, 'This was changed by someone else. Reload to see the latest.');
}

function invalid(field: string, message: string): DomainError {
  return new DomainError(HttpStatus.BAD_REQUEST, ERROR_CODES.COMMON_VALIDATION_FAILED, message, {
    fieldErrors: { [field]: [message] },
  });
}

function selfBlocked(what: string): DomainError {
  return DomainError.conflict(ADMIN_ERRORS.ADMIN_SELF_ACTION_BLOCKED, `You cannot ${what} your own account`);
}

function translate(err: unknown): unknown {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return err;
  const target = Array.isArray(err.meta?.['target']) ? (err.meta['target'] as string[]) : [];
  if (err.code === 'P2002' && target.includes('email')) {
    return DomainError.conflict(ADMIN_ERRORS.ADMIN_EMAIL_TAKEN, 'That email is already in use');
  }
  if (err.code === 'P2002') {
    return DomainError.conflict(ADMIN_ERRORS.ADMIN_USERNAME_TAKEN, 'That username is already taken. Choose another.');
  }
  if (err.code === 'P2003') return DomainError.notFound();
  return err;
}
