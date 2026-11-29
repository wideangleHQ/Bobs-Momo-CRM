// Server-side operations on the two protected identities (Amendment 1.3). They
// are deliberately not dashboard features. Dry run unless --apply is given.
//
//   Create the WideAngle Admin account (P-01: at most one is created here):
//     ADMIN_TEMP_PASSWORD=... bun run prisma/system-accounts.ts create-admin --username wideangle.admin [--apply]
//
//   Owner recovery (section 12.4): a temporary password, must-change, lockout
//   cleared, every session ended, audited. Run only on the Owner's written request.
//     OWNER_TEMP_PASSWORD=... bun run prisma/system-accounts.ts recover-owner \
//       --engineer "Name" --ticket "REF-123" --reason "Forgot password" [--apply]
//
// Passwords are read from the environment, never from the command line, and
// are never printed or written to the audit log.
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { forgetCachedAccess } from './access-cache';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function required(value: string | undefined, what: string): string {
  if (!value || value.trim() === '') {
    console.error(`missing ${what}`);
    process.exit(2);
  }
  return value.trim();
}

async function createAdmin(prisma: PrismaClient, apply: boolean): Promise<void> {
  const username = required(arg('username'), '--username').toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) required(undefined, 'a valid --username (3-40 of a-z 0-9 . _ -)');
  const password = required(process.env['ADMIN_TEMP_PASSWORD'], 'ADMIN_TEMP_PASSWORD');
  if (password.length < 8) required(undefined, 'ADMIN_TEMP_PASSWORD of at least 8 characters');

  const existingAdmin = await prisma.user.findFirst({ where: { systemRole: 'ADMIN' }, select: { username: true } });
  if (existingAdmin) {
    console.error(`An Admin account already exists (${existingAdmin.username}). Not creating a second one.`);
    process.exit(1);
  }
  if (await prisma.user.findUnique({ where: { username } })) {
    console.error(`Username ${username} is taken.`);
    process.exit(1);
  }
  console.log(`create-admin: ${username}, must change password at first sign-in`);
  if (!apply) return console.log('Dry run. Re-run with --apply.');

  await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        username,
        passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
        systemRole: 'ADMIN',
        accessManaged: true,
        roleKey: null,
        mustReset: true,
      },
    });
    await tx.auditLog.create({
      data: {
        actorLabel: 'system-accounts',
        action: 'access.admin.create',
        entityType: 'User',
        entityId: user.id,
        after: { username },
      },
    });
  });
  console.log('Admin account created.');
}

async function recoverOwner(prisma: PrismaClient, apply: boolean): Promise<void> {
  const engineer = required(arg('engineer'), '--engineer');
  const ticket = required(arg('ticket'), '--ticket');
  const reason = required(arg('reason'), '--reason');
  const password = required(process.env['OWNER_TEMP_PASSWORD'], 'OWNER_TEMP_PASSWORD');
  if (password.length < 8) required(undefined, 'OWNER_TEMP_PASSWORD of at least 8 characters');

  const owner = await prisma.user.findFirst({ where: { systemRole: 'OWNER' }, select: { id: true, username: true } });
  if (!owner) {
    console.error('No protected Owner account exists. Nothing recovered.');
    process.exit(1);
  }
  console.log(`recover-owner: ${owner.username} (ticket ${ticket}, by ${engineer})`);
  if (!apply) return console.log('Dry run. Re-run with --apply.');

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: owner.id },
      data: {
        passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
        mustReset: true,
        failedLogins: 0,
        lockedUntil: null,
        status: 'ACTIVE',
        accessVersion: { increment: 1 },
      },
    });
    await tx.refreshToken.updateMany({ where: { userId: owner.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.auditLog.create({
      data: {
        actorLabel: 'recovery-script',
        action: 'access.owner.recovery',
        entityType: 'User',
        entityId: owner.id,
        after: { engineer, ticket, reason },
      },
    });
  });
  await forgetCachedAccess([owner.id]);
  console.log('Owner recovered. The Owner must change the password at the next sign-in.');
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaClient();
  try {
    if (command === 'create-admin') await createAdmin(prisma, apply);
    else if (command === 'recover-owner') await recoverOwner(prisma, apply);
    else {
      console.error('usage: system-accounts.ts create-admin|recover-owner [options] [--apply]');
      process.exit(2);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
