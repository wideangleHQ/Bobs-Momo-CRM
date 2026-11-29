// Moves existing accounts from the nine fixed roles to the access model of
// Amendment 1.3, without changing what any of them can do except the rules that
// are now Owner/Admin only (user management, password resets, audit log).
//
//   bun run prisma/convert-access-control.ts            dry run, writes nothing
//   bun run prisma/convert-access-control.ts --apply    writes
//
// What --apply does, in one transaction:
//   1. Creates one position per legacy role (except Owner), named after the
//      role, whose baseline is the role's grantable permissions at outlet or
//      all-outlet scope. Self-service keys are implicit and are not copied.
//   2. Gives every unconverted, non-Owner account the position of its role, and
//      outlet access per module: "All outlets" where the role had all-outlet
//      scope, otherwise the account's current UserOutlet rows.
//   3. Marks each such account accessManaged and bumps its access version.
//   4. Writes one audit row per account (actor label convert-access-control).
//
// It never changes usernames, passwords, statuses or the Owner. It never
// deletes. Accounts already converted are skipped, so it can be re-run.
// Owner-role accounts: if exactly one exists it should already be the protected
// OWNER (the migration does that); if not, this script reports and leaves them.
import { PrismaClient, type AccessModule, type RoleKey } from '@prisma/client';
import { PERMISSIONS, PERMISSION_INFO, isGrantable, type PermissionKey } from '@bobs-momo/shared';
import { forgetCachedAccess } from './access-cache';

const ROLE_LABELS: Record<Exclude<RoleKey, 'OWNER'>, string> = {
  OPERATIONS_MANAGER: 'Operations Manager',
  STORE_MANAGER: 'Store Manager',
  KITCHEN_MANAGER: 'Kitchen Manager',
  INVENTORY_MANAGER: 'Inventory Manager',
  PURCHASE_MANAGER: 'Purchase Manager',
  HR_ACCOUNTS: 'HR and Accounts',
  KITCHEN_STAFF: 'Kitchen Staff',
  COUNTER_CASHIER: 'Counter Cashier',
};

export function baselineFor(role: string): PermissionKey[] {
  return Object.entries(PERMISSIONS[role] ?? {})
    .filter(([key, mod]) => isGrantable(key) && mod !== 'S')
    .map(([key]) => key as PermissionKey)
    .sort();
}

/** Per module: all outlets if the role had any all-outlet key there, else its own outlets. */
export function moduleScopesFor(role: string): Map<AccessModule, 'ALL' | 'OWN'> {
  const out = new Map<AccessModule, 'ALL' | 'OWN'>();
  for (const [key, mod] of Object.entries(PERMISSIONS[role] ?? {})) {
    if (!isGrantable(key) || mod === 'S') continue;
    const info = PERMISSION_INFO[key as PermissionKey];
    if (!info.outletScoped || info.module === 'SETTINGS' || info.module === 'ACCOUNT') continue;
    const m = info.module as AccessModule;
    if (mod === 'A') out.set(m, 'ALL');
    else if (!out.has(m)) out.set(m, 'OWN');
  }
  return out;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const prisma = new PrismaClient();
  console.log(`convert-access-control: ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`);
  console.log(`database host: ${(() => { try { return new URL(process.env['DATABASE_URL'] ?? '').host; } catch { return 'unknown'; } })()}`);

  try {
    const owners = await prisma.user.findMany({ where: { roleKey: 'OWNER' }, select: { username: true, systemRole: true } });
    const protectedOwner = await prisma.user.findFirst({ where: { systemRole: 'OWNER' }, select: { username: true } });
    console.log(`\nOwner: protected=${protectedOwner?.username ?? 'NONE'}; owner-role accounts=${owners.map((o) => o.username).join(', ') || 'none'}`);
    if (!protectedOwner) {
      console.log('  !! No protected Owner. Not guessing which account it is: mark it by hand after confirming with the business,');
      console.log('     UPDATE "User" SET "systemRole"=\'OWNER\' WHERE username=\'<owner username>\';');
    }

    const users = await prisma.user.findMany({
      where: { accessManaged: false, systemRole: null, roleKey: { not: null }, NOT: { roleKey: 'OWNER' } },
      select: { id: true, username: true, roleKey: true, status: true, outlets: { select: { outletId: true } } },
      orderBy: { username: 'asc' },
    });
    const roles = [...new Set(users.map((u) => u.roleKey as Exclude<RoleKey, 'OWNER'>))];

    console.log(`\nPositions to create or reuse (${roles.length}):`);
    for (const r of roles) console.log(`  ${ROLE_LABELS[r]}: ${baselineFor(r).length} permissions`);
    console.log(`\nAccounts to convert (${users.length}):`);
    for (const u of users) {
      const scopes = [...moduleScopesFor(u.roleKey!)].map(([m, s]) => `${m}=${s === 'ALL' ? 'all' : `${u.outlets.length} outlet(s)`}`);
      console.log(`  ${u.username} [${u.status}] -> ${ROLE_LABELS[u.roleKey as Exclude<RoleKey, 'OWNER'>]}; ${scopes.join(', ') || 'no outlet-scoped modules'}`);
    }
    if (!apply) {
      console.log('\nNothing written. Re-run with --apply to convert.');
      return;
    }

    await prisma.$transaction(
      async (tx) => {
        const positionIds = new Map<string, string>();
        for (const r of roles) {
          const name = ROLE_LABELS[r];
          const existing = await tx.position.findUnique({ where: { nameKey: name.toLowerCase() } });
          const position =
            existing ??
            (await tx.position.create({
              data: {
                name,
                nameKey: name.toLowerCase(),
                description: `Created from the legacy ${r} role`,
                permissions: { create: baselineFor(r).map((permissionKey) => ({ permissionKey })) },
              },
            }));
          positionIds.set(r, position.id);
        }
        for (const u of users) {
          const positionId = positionIds.get(u.roleKey!)!;
          await tx.userPosition.create({ data: { userId: u.id, positionId } });
          for (const [module, scope] of moduleScopesFor(u.roleKey!)) {
            await tx.userModuleAccess.create({ data: { userId: u.id, module, allOutlets: scope === 'ALL' } });
            if (scope === 'OWN' && u.outlets.length > 0) {
              await tx.userModuleOutlet.createMany({
                data: u.outlets.map((o) => ({ userId: u.id, module, outletId: o.outletId })),
              });
            }
          }
          await tx.user.update({
            where: { id: u.id },
            data: { accessManaged: true, accessVersion: { increment: 1 } },
          });
          await tx.auditLog.create({
            data: {
              actorLabel: 'convert-access-control',
              action: 'access.user.convert',
              entityType: 'User',
              entityId: u.id,
              after: { fromRole: u.roleKey, positionId, outletIds: u.outlets.map((o) => o.outletId) },
            },
          });
        }
        await tx.position.updateMany({ where: { id: { in: [...positionIds.values()] } }, data: { everAssigned: true } });
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    await forgetCachedAccess(users.map((u) => u.id));
    console.log(`\nConverted ${users.length} account(s). Signed-in sessions refresh on their next request.`);
  } finally {
    await prisma.$disconnect();
  }
}

// Importable by tests for baselineFor and moduleScopesFor; runs only as a script.
if (process.argv[1]?.includes('convert-access-control')) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
