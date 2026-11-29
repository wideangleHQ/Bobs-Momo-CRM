-- Amendment 1.3: dashboard access control. Additive only: no existing column is
-- dropped and no row is deleted. Existing accounts keep their nine-role access
-- (accessManaged = false) until prisma/convert-access-control.ts moves them.

CREATE TYPE "SystemRole" AS ENUM ('OWNER', 'ADMIN');
CREATE TYPE "PositionStatus" AS ENUM ('ACTIVE', 'ARCHIVED');
CREATE TYPE "OverrideEffect" AS ENUM ('GRANT', 'DENY');
CREATE TYPE "AccessModule" AS ENUM ('SALES', 'INVENTORY', 'PURCHASE', 'REPORTS', 'TASKS', 'CRM', 'MESSAGING', 'WORKFORCE');

ALTER TABLE "User"
  ALTER COLUMN "roleKey" DROP NOT NULL,
  ADD COLUMN "systemRole" "SystemRole",
  ADD COLUMN "accessManaged" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "accessVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "createdById" UUID;

-- Exactly one primary Owner, enforced by the database.
CREATE UNIQUE INDEX "User_single_owner" ON "User" ("systemRole") WHERE "systemRole" = 'OWNER';

-- The existing Owner keeps its identity, username and password. It is marked
-- only when exactly one OWNER-role account exists; with zero or several, nothing
-- is marked and prisma/convert-access-control.ts reports it for a human decision.
UPDATE "User" SET "systemRole" = 'OWNER'
WHERE "roleKey" = 'OWNER'
  AND (SELECT count(*) FROM "User" WHERE "roleKey" = 'OWNER') = 1;

CREATE TABLE "Position" (
  "id" UUID NOT NULL,
  "name" TEXT NOT NULL,
  "nameKey" TEXT NOT NULL,
  "description" TEXT,
  "status" "PositionStatus" NOT NULL DEFAULT 'ACTIVE',
  "everAssigned" BOOLEAN NOT NULL DEFAULT false,
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdById" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Position_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Position_nameKey_key" ON "Position" ("nameKey");

CREATE TABLE "UserPosition" (
  "userId" UUID NOT NULL,
  "positionId" UUID NOT NULL,
  "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "assignedById" UUID,
  CONSTRAINT "UserPosition_pkey" PRIMARY KEY ("userId", "positionId")
);
CREATE INDEX "UserPosition_positionId_idx" ON "UserPosition" ("positionId");
ALTER TABLE "UserPosition" ADD CONSTRAINT "UserPosition_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserPosition" ADD CONSTRAINT "UserPosition_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "Position"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "PositionPermission" (
  "positionId" UUID NOT NULL,
  "permissionKey" TEXT NOT NULL,
  CONSTRAINT "PositionPermission_pkey" PRIMARY KEY ("positionId", "permissionKey")
);
ALTER TABLE "PositionPermission" ADD CONSTRAINT "PositionPermission_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "Position"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "UserPermissionOverride" (
  "userId" UUID NOT NULL,
  "permissionKey" TEXT NOT NULL,
  "effect" "OverrideEffect" NOT NULL,
  "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "setById" UUID,
  CONSTRAINT "UserPermissionOverride_pkey" PRIMARY KEY ("userId", "permissionKey")
);
ALTER TABLE "UserPermissionOverride" ADD CONSTRAINT "UserPermissionOverride_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "UserModuleAccess" (
  "userId" UUID NOT NULL,
  "module" "AccessModule" NOT NULL,
  "allOutlets" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "UserModuleAccess_pkey" PRIMARY KEY ("userId", "module")
);
ALTER TABLE "UserModuleAccess" ADD CONSTRAINT "UserModuleAccess_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "UserModuleOutlet" (
  "userId" UUID NOT NULL,
  "module" "AccessModule" NOT NULL,
  "outletId" UUID NOT NULL,
  CONSTRAINT "UserModuleOutlet_pkey" PRIMARY KEY ("userId", "module", "outletId")
);
CREATE INDEX "UserModuleOutlet_outletId_idx" ON "UserModuleOutlet" ("outletId");
ALTER TABLE "UserModuleOutlet" ADD CONSTRAINT "UserModuleOutlet_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserModuleOutlet" ADD CONSTRAINT "UserModuleOutlet_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
