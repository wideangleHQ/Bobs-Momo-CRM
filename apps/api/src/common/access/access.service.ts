import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AccessModule, SystemRole } from '@bobs-momo/shared';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { explainAccess, resolveAccess, type AccessInput, type ExplainedPermission, type Grants } from './resolve';

/** What the guards need about the caller, resolved once per access version. */
export interface AccessContext {
  userId: string;
  status: string;
  version: number;
  systemRole: SystemRole | null;
  fullAccess: boolean;
  grants: Grants;
}

// Short, and every access change also deletes the entry, so the TTL only
// bounds how long a missed invalidation could last.
const CACHE_TTL_SECONDS = 60;
const cacheKey = (userId: string): string => `access:ctx:${userId}`;

const ACCESS_INCLUDE = {
  outlets: { select: { outletId: true } },
  positions: {
    select: {
      position: {
        select: { id: true, name: true, status: true, permissions: { select: { permissionKey: true } } },
      },
    },
  },
  overrides: { select: { permissionKey: true, effect: true } },
  moduleAccess: { select: { module: true, allOutlets: true } },
  moduleOutlets: { select: { module: true, outletId: true } },
} satisfies Prisma.UserInclude;

type UserWithAccess = Prisma.UserGetPayload<{ include: typeof ACCESS_INCLUDE }>;

export function toAccessInput(u: UserWithAccess): AccessInput {
  return {
    systemRole: u.systemRole,
    roleKey: u.roleKey,
    accessManaged: u.accessManaged,
    legacyOutletIds: u.outlets.map((o) => o.outletId),
    positions: u.positions.map(({ position: p }) => ({
      id: p.id,
      name: p.name,
      status: p.status,
      keys: p.permissions.map((k) => k.permissionKey),
    })),
    overrides: u.overrides.map((o) => ({ key: o.permissionKey, effect: o.effect })),
    moduleAccess: u.moduleAccess.map((m) => ({
      module: m.module as AccessModule,
      allOutlets: m.allOutlets,
      outletIds: u.moduleOutlets.filter((o) => o.module === m.module).map((o) => o.outletId),
    })),
  };
}

/**
 * The single source of "what may this account do, and where". Every guard
 * reads it; nothing else computes permissions.
 */
@Injectable()
export class AccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * `atLeastVersion`: a token newer than the cached entry proves the entry is
   * stale (something changed the account outside this process's invalidation,
   * such as a maintenance script), so the database is read again.
   */
  async context(userId: string, atLeastVersion = 0): Promise<AccessContext | null> {
    const cached = await this.redis.get<AccessContext>(cacheKey(userId));
    if (cached && cached.version >= atLeastVersion) return cached;

    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: ACCESS_INCLUDE });
    if (!user) return null;
    const { fullAccess, grants } = resolveAccess(toAccessInput(user));
    const ctx: AccessContext = {
      userId,
      status: user.status,
      version: user.accessVersion,
      systemRole: user.systemRole,
      fullAccess,
      grants,
    };
    await this.redis.set(cacheKey(userId), ctx, CACHE_TTL_SECONDS);
    return ctx;
  }

  /** Loads an account's configuration and explains every permission. Owner/Admin screens only. */
  async explain(userId: string): Promise<{ input: AccessInput; permissions: ExplainedPermission[] } | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: ACCESS_INCLUDE });
    if (!user) return null;
    const input = toAccessInput(user);
    return { input, permissions: explainAccess(input) };
  }

  /**
   * Call inside the transaction that changes access. Bumping the version makes
   * every token issued before it stale on its next request.
   */
  async bump(tx: Prisma.TransactionClient, userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    await tx.user.updateMany({ where: { id: { in: userIds } }, data: { accessVersion: { increment: 1 } } });
  }

  /** Call after the transaction commits. */
  async forget(userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    await this.redis.del(...userIds.map(cacheKey));
  }
}
