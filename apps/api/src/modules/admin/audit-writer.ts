import type { Prisma } from '@prisma/client';
import type { AuthedRequest, AuthedUser } from '../../common/types/request';

/** Who did it and from where. Built once per request in the controller. */
export interface Actor {
  user: AuthedUser;
  ip: string | null;
  userAgent: string | null;
  /** Resolved once per request; see preloadActorLabel. */
  label?: string;
}

/**
 * Admin writes are interactive transactions with a time limit, and against a
 * remote database every statement inside one costs a round trip. Resolving the
 * actor's label before the transaction opens keeps that read out of it.
 */
export async function preloadActorLabel(db: Prisma.TransactionClient, actor: Actor): Promise<void> {
  actor.label ??= await actorLabel(db, actor.user);
}

/**
 * Interactive transaction limits for admin writes. Same values as the auth and
 * employee writes. maxWait covers waiting for a pooled connection (the pool is
 * 3 to 5); timeout covers the transaction itself, which is a handful of
 * statements at ~100 ms each against the Supabase pooler.
 */
export const ADMIN_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;

export function actorOf(req: AuthedRequest): Actor {
  if (!req.user) throw new Error('admin route reached without JwtAuthGuard');
  const agent = req.headers['user-agent'];
  return {
    user: req.user,
    ip: req.ip ?? null,
    userAgent: typeof agent === 'string' ? agent.slice(0, 200) : null,
  };
}

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId: string | null;
  outletId?: string | null;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
}

/**
 * Always called with the transaction client that carries the change itself. An
 * admin action that rolls back must leave no audit row, and one that commits
 * must not be able to commit without it.
 */
export async function writeAudit(
  tx: Prisma.TransactionClient,
  actor: Actor,
  entry: AuditEntry,
): Promise<void> {
  await tx.auditLog.create({
    data: {
      actorId: actor.user.sub,
      actorLabel: (actor.label ??= await actorLabel(tx, actor.user)),
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      outletId: entry.outletId ?? null,
      ip: actor.ip,
      userAgent: actor.userAgent,
      // Omitted rather than set to null: Prisma wants a sentinel for a null in
      // a nullable Json column, and an absent key reads the same downstream.
      ...(entry.before === undefined ? {} : { before: entry.before }),
      ...(entry.after === undefined ? {} : { after: entry.after }),
    },
  });
}

/**
 * "Priya Nayak (HR_ACCOUNTS)". Denormalised at write time so the row still
 * names a person after that user is disabled or renamed. One indexed read per
 * admin write, and admin writes are a handful a day.
 */
async function actorLabel(tx: Prisma.TransactionClient, user: AuthedUser): Promise<string> {
  const row = await tx.user.findUnique({
    where: { id: user.sub },
    select: { username: true, employee: { select: { fullName: true } } },
  });
  return `${row?.employee?.fullName ?? row?.username ?? user.sub} (${user.systemRole ?? (user.roleKey || 'user')})`;
}
