import {
  PERMISSIONS,
  PERMISSION_CATALOGUE,
  PERMISSION_INFO,
  isGrantable,
  isPermissionKey,
  type AccessModule,
  type PermissionKey,
  type ScopeModifier,
  type SystemRole,
} from '@bobs-momo/shared';

/**
 * The one place that turns an account's configuration into what it may do.
 * Pure: no database, no clock. AccessService feeds it; the guards, the admin
 * screens and the tests all read its output.
 *
 *   effective = (union of ACTIVE position baselines ∪ user GRANTs) − user DENYs
 *
 * Deny always wins. Positions are grant-only. Owner and Admin bypass it.
 */

export interface ResolvedGrant {
  modifier: ScopeModifier;
  /** Every active outlet, including ones created later. */
  allOutlets: boolean;
  /** For modifier O: the configured outlets (still intersected with active outlets at request time). */
  outletIds: string[];
}

export type Grants = Partial<Record<PermissionKey, ResolvedGrant>>;

export interface PositionInput {
  id: string;
  name: string;
  status: 'ACTIVE' | 'ARCHIVED';
  keys: string[];
}

export interface AccessInput {
  systemRole: SystemRole | null;
  roleKey: string | null;
  accessManaged: boolean;
  /** UserOutlet rows. Used only by accounts not yet managed. */
  legacyOutletIds: string[];
  positions: PositionInput[];
  overrides: Array<{ key: string; effect: 'GRANT' | 'DENY' }>;
  moduleAccess: Array<{ module: AccessModule; allOutlets: boolean; outletIds: string[] }>;
}

export interface ResolvedAccess {
  /** Owner, Admin, or a not-yet-converted account with the legacy OWNER role. */
  fullAccess: boolean;
  grants: Grants;
}

const ALL: ResolvedGrant = { modifier: 'A', allOutlets: true, outletIds: [] };
const SELF: ResolvedGrant = { modifier: 'S', allOutlets: false, outletIds: [] };

function fromModifier(modifier: ScopeModifier, outletIds: string[]): ResolvedGrant {
  if (modifier === 'A') return ALL;
  if (modifier === 'S') return SELF;
  return { modifier: 'O', allOutlets: false, outletIds };
}

export function isFullAccess(input: Pick<AccessInput, 'systemRole' | 'roleKey' | 'accessManaged'>): boolean {
  // A legacy OWNER-role account keeps the access it has today until the
  // conversion script runs; it is not given the OWNER identity or protection.
  return input.systemRole !== null || (!input.accessManaged && input.roleKey === 'OWNER');
}

/** Permissions every active account has, at its own account or rows. */
function implicitGrants(): Grants {
  const out: Grants = {};
  for (const p of PERMISSION_CATALOGUE) {
    if (p.holder === 'IMPLICIT') out[p.key] = p.key === 'auth.session.create' ? ALL : SELF;
  }
  return out;
}

/** The union of active position baselines, then grants added, then denies removed. */
export function effectiveKeys(input: Pick<AccessInput, 'positions' | 'overrides'>): Set<PermissionKey> {
  const keys = new Set<PermissionKey>();
  for (const p of input.positions) {
    if (p.status !== 'ACTIVE') continue;
    for (const k of p.keys) if (isGrantable(k)) keys.add(k as PermissionKey);
  }
  for (const o of input.overrides) {
    if (o.effect === 'GRANT' && isGrantable(o.key)) keys.add(o.key as PermissionKey);
  }
  for (const o of input.overrides) {
    if (o.effect === 'DENY' && isPermissionKey(o.key)) keys.delete(o.key);
  }
  return keys;
}

export function resolveAccess(input: AccessInput): ResolvedAccess {
  if (isFullAccess(input)) {
    const grants: Grants = {};
    for (const [key, modifier] of Object.entries(PERMISSIONS['OWNER'] ?? {})) {
      grants[key as PermissionKey] = fromModifier(modifier, []);
    }
    return { fullAccess: true, grants };
  }

  if (!input.accessManaged) {
    // Not converted yet: the nine-role matrix, minus everything that is now
    // Owner/Admin only (user management, password resets, audit log, outlets).
    const grants: Grants = { ...implicitGrants() };
    const role = input.roleKey ? (PERMISSIONS[input.roleKey] ?? {}) : {};
    for (const [key, modifier] of Object.entries(role)) {
      if (!isPermissionKey(key) || PERMISSION_INFO[key].holder === 'SYSTEM_ONLY') continue;
      grants[key] = fromModifier(modifier, input.legacyOutletIds);
    }
    addSelfFallback(grants);
    return { fullAccess: false, grants };
  }

  const grants: Grants = { ...implicitGrants() };
  const access = new Map(input.moduleAccess.map((m) => [m.module, m]));
  for (const key of effectiveKeys(input)) {
    const info = PERMISSION_INFO[key];
    if (!info.outletScoped || info.module === 'SETTINGS' || info.module === 'ACCOUNT') {
      grants[key] = ALL;
      continue;
    }
    const scope = access.get(info.module);
    grants[key] = scope?.allOutlets
      ? ALL
      : { modifier: 'O', allOutlets: false, outletIds: scope?.outletIds ?? [] };
  }
  addSelfFallback(grants);
  return { fullAccess: false, grants };
}

/**
 * Not granted a managerial read: the account still sees its own rows (own
 * attendance, shifts, leave, tasks), filtered by its employee record. Belongs
 * to the Employee scope (P-15).
 */
function addSelfFallback(grants: Grants): void {
  for (const p of PERMISSION_CATALOGUE) {
    if (p.holder === 'SELF_FALLBACK' && !grants[p.key]) grants[p.key] = SELF;
  }
}

// ---- explanation for the Owner/Admin screens ------------------------------

export type PermissionSource = 'SYSTEM' | 'LEGACY_ROLE' | 'POSITIONS' | 'GRANT' | 'DENY' | 'NONE' | 'IMPLICIT';

export interface ExplainedPermission {
  key: PermissionKey;
  allowed: boolean;
  source: PermissionSource;
  /** Active positions that grant it, whether or not a Deny wins. */
  fromPositions: string[];
  override: 'GRANT' | 'DENY' | null;
}

export function explainAccess(input: AccessInput): ExplainedPermission[] {
  const full = isFullAccess(input);
  const overrides = new Map(input.overrides.filter((o) => isPermissionKey(o.key)).map((o) => [o.key, o.effect]));
  return PERMISSION_CATALOGUE.map((p) => {
    const fromPositions = input.positions
      .filter((pos) => pos.status === 'ACTIVE' && pos.keys.includes(p.key))
      .map((pos) => pos.name);
    const override = overrides.get(p.key) ?? null;
    if (full) return { key: p.key, allowed: true, source: 'SYSTEM', fromPositions, override };
    if (p.holder === 'IMPLICIT') return { key: p.key, allowed: true, source: 'IMPLICIT', fromPositions, override };
    if (p.holder === 'SYSTEM_ONLY') return { key: p.key, allowed: false, source: 'NONE', fromPositions, override };
    if (!input.accessManaged) {
      const inRole = Boolean(input.roleKey && PERMISSIONS[input.roleKey]?.[p.key]);
      return { key: p.key, allowed: inRole, source: inRole ? 'LEGACY_ROLE' : 'NONE', fromPositions, override };
    }
    if (override === 'DENY') return { key: p.key, allowed: false, source: 'DENY', fromPositions, override };
    if (override === 'GRANT') return { key: p.key, allowed: true, source: 'GRANT', fromPositions, override };
    if (fromPositions.length > 0) return { key: p.key, allowed: true, source: 'POSITIONS', fromPositions, override };
    return { key: p.key, allowed: false, source: 'NONE', fromPositions, override };
  });
}
