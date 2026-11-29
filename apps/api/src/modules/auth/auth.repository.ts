import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';

type Tx = Prisma.TransactionClient;

// Queries only. Every decision about what a null row means belongs in the service.
// What a login needs to know about the employee row behind an account.
const EMPLOYEE_FIELDS = {
  id: true,
  fullName: true,
  status: true,
  eligibleForWorkflows: true,
} as const;

@Injectable()
export class AuthRepository {
  constructor(private readonly prisma: PrismaService) {}

  findUserByIdentifier(identifier: string) {
    const where = identifier.includes('@')
      ? { email: identifier.toLowerCase() }
      : { username: identifier.toLowerCase() };
    return this.prisma.user.findUnique({
      where,
      include: { employee: { select: EMPLOYEE_FIELDS }, outlets: true },
    });
  }

  findUserById(id: string) {
    return this.prisma.user.findUnique({
      where: { id },
      include: { employee: { select: EMPLOYEE_FIELDS }, outlets: true },
    });
  }

  findRefreshToken(tokenHash: string) {
    return this.prisma.refreshToken.findUnique({ where: { tokenHash } });
  }

  /** The refresh path needs both, and every hard page load waits on it. */
  findRefreshTokenWithUser(tokenHash: string) {
    return this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: {
        user: { include: { employee: { select: { id: true, fullName: true } }, outlets: true } },
      },
    });
  }

  revokeFamily(familyId: string) {
    return this.prisma.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  revokeAllForUser(tx: Tx, userId: string) {
    return tx.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /**
   * Revokes the presented token and issues its successor in ONE statement,
   * which Postgres runs as a single atomic transaction: one round trip instead
   * of BEGIN, UPDATE, INSERT, COMMIT. The update only matches a token that is
   * still live, so of two simultaneous refreshes with the same token exactly
   * one rotates; the other gets no row back.
   *
   * Dates are parameters (UTC from the app), never now(): these columns are
   * timestamp without time zone and now() would be read in the session zone.
   */
  async rotateRefreshToken(input: {
    presentedId: string;
    newId: string;
    tokenHash: string;
    expiresAt: Date;
    userAgent: string | null;
    ip: string | null;
    now: Date;
  }): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      WITH revoked AS (
        UPDATE "RefreshToken" SET "revokedAt" = ${input.now}
        WHERE "id" = ${input.presentedId}::uuid AND "revokedAt" IS NULL
        RETURNING "userId", "familyId"
      )
      INSERT INTO "RefreshToken" ("id", "userId", "tokenHash", "familyId", "expiresAt", "userAgent", "ip", "createdAt")
      SELECT ${input.newId}::uuid, "userId", ${input.tokenHash}, "familyId", ${input.expiresAt}, ${input.userAgent}, ${input.ip}, ${input.now}
      FROM revoked
      RETURNING "id"`;
    return rows.length === 1;
  }

  createRefreshToken(tx: Tx, data: Prisma.RefreshTokenUncheckedCreateInput) {
    return tx.refreshToken.create({ data });
  }

  recordFailedLogin(id: string, failedLogins: number, lockedUntil: Date | null) {
    return this.prisma.user.update({ where: { id }, data: { failedLogins, lockedUntil } });
  }

  recordSuccessfulLogin(tx: Tx, id: string) {
    return tx.user.update({
      where: { id },
      data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
  }

  setPassword(tx: Tx, id: string, passwordHash: string, mustReset: boolean) {
    return tx.user.update({
      where: { id },
      data: { passwordHash, mustReset, failedLogins: 0, lockedUntil: null },
    });
  }

  writeAudit(tx: Tx, data: Prisma.AuditLogUncheckedCreateInput) {
    return tx.auditLog.create({ data });
  }
}
