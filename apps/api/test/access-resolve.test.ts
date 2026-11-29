import { describe, expect, test } from 'bun:test';
import { PERMISSION_CATALOGUE, PERMISSIONS, type AccessModule } from '@bobs-momo/shared';
import { effectiveKeys, explainAccess, resolveAccess, type AccessInput, type PositionInput } from '../src/common/access/resolve';
import { baselineFor, moduleScopesFor } from '../prisma/convert-access-control';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'aaaaaaaa-0000-4000-8000-000000000002';

const pos = (name: string, keys: string[], status: 'ACTIVE' | 'ARCHIVED' = 'ACTIVE'): PositionInput => ({
  id: name,
  name,
  status,
  keys,
});

function input(over: Partial<AccessInput> = {}): AccessInput {
  return {
    systemRole: null,
    roleKey: null,
    accessManaged: true,
    legacyOutletIds: [],
    positions: [],
    overrides: [],
    moduleAccess: [],
    ...over,
  };
}

const keysOf = (i: AccessInput) => [...effectiveKeys(i)].sort();

describe('permission resolution: union, grants, denies', () => {
  const storeManager = pos('Store Manager', ['sales.entry.read', 'sales.entry.create']);
  const inventory = pos('Inventory Controller', ['inventory.stock.read', 'inventory.adjustment.create', 'purchase.request.read']);

  test('one position: exactly its baseline', () => {
    expect(keysOf(input({ positions: [storeManager] }))).toEqual(['sales.entry.create', 'sales.entry.read']);
  });

  test('several positions: the union', () => {
    expect(keysOf(input({ positions: [storeManager, inventory] }))).toHaveLength(5);
  });

  test('a permission granted by one or by several positions is granted once', () => {
    const twice = pos('Twice', ['sales.entry.read']);
    const thrice = pos('Thrice', ['sales.entry.read']);
    expect(keysOf(input({ positions: [storeManager, twice, thrice] }))).toEqual(['sales.entry.create', 'sales.entry.read']);
  });

  test('a user GRANT adds a permission no position gives', () => {
    const i = input({ positions: [storeManager], overrides: [{ key: 'analytics.sales.read', effect: 'GRANT' }] });
    expect(keysOf(i)).toContain('analytics.sales.read');
  });

  test('a user DENY removes a permission that two positions grant', () => {
    const second = pos('Second', ['inventory.adjustment.create']);
    const i = input({ positions: [inventory, second], overrides: [{ key: 'inventory.adjustment.create', effect: 'DENY' }] });
    expect(keysOf(i)).not.toContain('inventory.adjustment.create');
  });

  test('DENY wins over an individual GRANT of the same key (cannot coexist, but the resolver is safe anyway)', () => {
    const i = input({
      overrides: [
        { key: 'sales.entry.read', effect: 'GRANT' },
        { key: 'sales.entry.read', effect: 'DENY' },
      ],
    });
    expect(keysOf(i)).not.toContain('sales.entry.read');
  });

  test('the brief example: Store Manager + Inventory Controller, deny adjust, grant sales report', () => {
    const i = input({
      positions: [storeManager, inventory],
      overrides: [
        { key: 'inventory.adjustment.create', effect: 'DENY' },
        { key: 'analytics.sales.read', effect: 'GRANT' },
      ],
    });
    expect(keysOf(i)).toEqual([
      'analytics.sales.read',
      'inventory.stock.read',
      'purchase.request.read',
      'sales.entry.create',
      'sales.entry.read',
    ]);
  });

  test('the truth table: no grant anywhere and Inherit means not allowed', () => {
    const rows: Array<[boolean, boolean, 'GRANT' | 'DENY' | null, boolean]> = [
      [true, false, null, true],
      [false, true, null, true],
      [true, false, 'DENY', false],
      [false, false, 'GRANT', true],
      [true, true, 'DENY', false],
      [false, false, null, false],
    ];
    for (const [a, b, ov, expected] of rows) {
      const i = input({
        positions: [pos('A', a ? ['sales.entry.read'] : []), pos('B', b ? ['sales.entry.read'] : [])],
        overrides: ov ? [{ key: 'sales.entry.read', effect: ov }] : [],
      });
      expect(effectiveKeys(i).has('sales.entry.read')).toBe(expected);
    }
  });

  test('no positions and no overrides: only the implicit own-account permissions', () => {
    const r = resolveAccess(input());
    expect(Object.keys(r.grants).sort()).toEqual(
      PERMISSION_CATALOGUE.filter((p) => p.holder === 'IMPLICIT' || p.holder === 'SELF_FALLBACK')
        .map((p) => p.key)
        .sort(),
    );
    expect(r.grants['auth.session.create']?.modifier).toBe('A');
    expect(r.grants['workforce.attendance.read']?.modifier).toBe('S');
  });

  test('an archived position contributes nothing; removing a position removes only what it alone gave', () => {
    expect(keysOf(input({ positions: [pos('Old', ['sales.entry.read'], 'ARCHIVED')] }))).toEqual([]);
    const both = input({ positions: [storeManager, pos('Reader', ['sales.entry.read'])] });
    const without = input({ positions: [pos('Reader', ['sales.entry.read'])] });
    expect(keysOf(both)).toContain('sales.entry.create');
    expect(keysOf(without)).toEqual(['sales.entry.read']);
  });

  test('a baseline change is picked up: the resolver reads keys as given', () => {
    const before = input({ positions: [pos('P', ['sales.entry.read'])] });
    const after = input({ positions: [pos('P', ['sales.entry.read', 'sales.entry.amend'])] });
    expect(keysOf(after).length - keysOf(before).length).toBe(1);
  });

  test('unknown, deprecated and Owner/Admin-only keys are ignored in positions and grants', () => {
    const i = input({
      positions: [pos('P', ['sales.view', 'admin.user.create', 'auth.password.reset_other'])],
      overrides: [{ key: 'admin.audit.read', effect: 'GRANT' }, { key: 'not.a.key', effect: 'GRANT' }],
    });
    expect(keysOf(i)).toEqual([]);
    expect(resolveAccess(i).grants['admin.user.create']).toBeUndefined();
  });
});

describe('outlet scope per module', () => {
  const sales = (outletIds: string[], all = false) => ({ module: 'SALES' as AccessModule, allOutlets: all, outletIds });

  test('an outlet-scoped key takes the outlets of its own module only', () => {
    const r = resolveAccess(
      input({
        positions: [pos('P', ['sales.entry.read', 'inventory.stock.read'])],
        moduleAccess: [sales([A]), { module: 'INVENTORY', allOutlets: false, outletIds: [B] }],
      }),
    );
    expect(r.grants['sales.entry.read']).toEqual({ modifier: 'O', allOutlets: false, outletIds: [A] });
    expect(r.grants['inventory.stock.read']).toEqual({ modifier: 'O', allOutlets: false, outletIds: [B] });
  });

  test('All outlets is a flag, not a list', () => {
    const r = resolveAccess(input({ positions: [pos('P', ['sales.entry.read'])], moduleAccess: [sales([], true)] }));
    expect(r.grants['sales.entry.read']).toEqual({ modifier: 'A', allOutlets: true, outletIds: [] });
  });

  test('a permission with no outlet configured for its module reaches no outlet', () => {
    const r = resolveAccess(input({ positions: [pos('P', ['sales.entry.read'])] }));
    expect(r.grants['sales.entry.read']).toEqual({ modifier: 'O', allOutlets: false, outletIds: [] });
  });

  test('outlets without the permission give nothing', () => {
    const r = resolveAccess(input({ moduleAccess: [sales([A], true)] }));
    expect(r.grants['sales.entry.read']).toBeUndefined();
  });

  test('a key on shared data (the item master, suppliers) is not outlet-scoped', () => {
    const r = resolveAccess(input({ positions: [pos('P', ['inventory.item.read', 'vendor.vendor.read'])] }));
    expect(r.grants['inventory.item.read']?.allOutlets).toBe(true);
    expect(r.grants['vendor.vendor.read']?.allOutlets).toBe(true);
  });
});

describe('system roles and legacy accounts', () => {
  test('OWNER and ADMIN get the full Owner matrix and ignore positions and denies', () => {
    for (const systemRole of ['OWNER', 'ADMIN'] as const) {
      const r = resolveAccess(input({ systemRole, overrides: [{ key: 'sales.entry.read', effect: 'DENY' }] }));
      expect(r.fullAccess).toBe(true);
      expect(Object.keys(r.grants).sort()).toEqual(Object.keys(PERMISSIONS['OWNER'] ?? {}).sort());
      expect(r.grants['admin.user.create']?.allOutlets).toBe(true);
    }
  });

  test('a not-yet-converted account keeps its role, minus the Owner/Admin-only keys', () => {
    const r = resolveAccess(input({ accessManaged: false, roleKey: 'HR_ACCOUNTS', legacyOutletIds: [A] }));
    expect(r.fullAccess).toBe(false);
    expect(r.grants['workforce.salary.read']).toBeDefined();
    expect(r.grants['admin.user.create']).toBeUndefined();
    expect(r.grants['auth.password.reset_other']).toBeUndefined();

    const mgr = resolveAccess(input({ accessManaged: false, roleKey: 'STORE_MANAGER', legacyOutletIds: [A] }));
    expect(mgr.grants['sales.entry.read']).toEqual({ modifier: 'O', allOutlets: false, outletIds: [A] });
  });

  test('a converted account never falls back to its old role, even with everything removed', () => {
    const r = resolveAccess(input({ accessManaged: true, roleKey: 'OPERATIONS_MANAGER' }));
    expect(r.grants['inventory.stock.read']).toBeUndefined();
  });

  test('explain names the positions behind a permission and the override that beat them', () => {
    const rows = explainAccess(
      input({
        positions: [pos('Store Manager', ['sales.entry.read']), pos('Counter', ['sales.entry.read'])],
        overrides: [{ key: 'sales.entry.read', effect: 'DENY' }],
      }),
    );
    const row = rows.find((r) => r.key === 'sales.entry.read')!;
    expect(row).toMatchObject({ allowed: false, source: 'DENY', fromPositions: ['Store Manager', 'Counter'] });
  });
});

describe('conversion of the nine roles', () => {
  test('a role becomes a position with its outlet and all-outlet keys, never self-service or Owner/Admin keys', () => {
    const base = baselineFor('STORE_MANAGER');
    expect(base).toContain('sales.entry.create');
    expect(base).not.toContain('auth.password.change');
    expect(base).not.toContain('admin.user.read');
    expect(base).not.toContain('auth.password.reset_other');
  });

  test('module scopes follow the role: all outlets where it had them, own outlets otherwise', () => {
    expect(moduleScopesFor('OPERATIONS_MANAGER').get('INVENTORY')).toBe('ALL');
    expect(moduleScopesFor('STORE_MANAGER').get('SALES')).toBe('OWN');
    expect(moduleScopesFor('INVENTORY_MANAGER').get('SALES')).toBeUndefined();
  });

  test('a converted account resolves to exactly what its role gave, minus Owner/Admin-only keys', () => {
    for (const role of Object.keys(PERMISSIONS).filter((r) => r !== 'OWNER')) {
      const legacy = resolveAccess(input({ accessManaged: false, roleKey: role, legacyOutletIds: [A] }));
      const scopes = moduleScopesFor(role);
      const converted = resolveAccess(
        input({
          positions: [pos(role, baselineFor(role))],
          moduleAccess: [...scopes].map(([module, s]) => ({ module, allOutlets: s === 'ALL', outletIds: s === 'ALL' ? [] : [A] })),
        }),
      );
      expect(Object.keys(converted.grants).sort()).toEqual(Object.keys(legacy.grants).sort());
    }
  });
});
