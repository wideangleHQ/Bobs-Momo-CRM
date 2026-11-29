'use client';

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { AccessConfigInput, AccessModule, PermissionInfo } from '@bobs-momo/shared';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { listOutlets, type Outlet } from './api';
import {
  accessKeys,
  getCatalogue,
  listPositions,
  previewAccess,
  type Catalogue,
  type ExplainedPermission,
  type Position,
} from './access-api';

export type AccessSection = 'positions' | 'permissions' | 'outlets' | 'summary';

export const EMPTY_ACCESS: AccessConfigInput = { positionIds: [], overrides: {}, outletAccess: [] };

/** Catalogue, positions and outlets, loaded once for every section. */
export function useAccessData() {
  const catalogue = useQuery({ queryKey: accessKeys.catalogue(), queryFn: getCatalogue, staleTime: Infinity });
  const positions = useQuery({ queryKey: accessKeys.positions(), queryFn: listPositions, staleTime: 30_000 });
  const outlets = useQuery({ queryKey: ['admin', 'outlets-active'], queryFn: listOutlets, staleTime: 60_000 });
  return {
    catalogue: catalogue.data,
    positions: positions.data?.filter((p) => p.status === 'ACTIVE') ?? [],
    allPositions: positions.data ?? [],
    outlets: (outlets.data?.data ?? []).filter((o) => o.isActive !== false),
    loading: catalogue.isLoading || positions.isLoading || outlets.isLoading,
  };
}

/**
 * The effective result always comes from the server's resolver, never from a
 * calculation in the browser, so what the screen says is what the API does.
 */
export function useAccessPreview(value: AccessConfigInput, enabled = true) {
  const key = JSON.stringify(value);
  return useQuery({
    queryKey: ['admin', 'access-preview', key],
    queryFn: () => previewAccess(value),
    enabled,
    staleTime: 30_000,
    placeholderData: (prev) => prev,
  });
}

function sourceText(p: ExplainedPermission | undefined): string {
  if (!p) return '';
  switch (p.source) {
    case 'POSITIONS':
      return `From ${p.fromPositions.join(', ')}`;
    case 'GRANT':
      return p.fromPositions.length ? 'Granted to this user (also from a position)' : 'Granted to this user';
    case 'DENY':
      return p.fromPositions.length ? `Denied for this user (would come from ${p.fromPositions.join(', ')})` : 'Denied for this user';
    case 'SYSTEM':
      return 'Full access';
    case 'LEGACY_ROLE':
      return 'From the old role';
    default:
      return 'Not given';
  }
}

function grantable(catalogue: Catalogue): PermissionInfo[] {
  return catalogue.permissions.filter((p) => p.holder === 'GRANTABLE' || p.holder === 'SELF_FALLBACK');
}

function groupByModule(perms: PermissionInfo[]): Array<[string, PermissionInfo[]]> {
  const map = new Map<string, PermissionInfo[]>();
  for (const p of perms) map.set(p.module, [...(map.get(p.module) ?? []), p]);
  return [...map];
}

// ---- 1. positions -----------------------------------------------------------

export function PositionsSection({
  positions,
  value,
  onChange,
}: {
  positions: Position[];
  value: AccessConfigInput;
  onChange: (v: AccessConfigInput) => void;
}) {
  if (positions.length === 0) {
    return <p className="text-sm text-text-muted">No positions yet. Create them under Admin, Positions.</p>;
  }
  const toggle = (id: string, on: boolean) =>
    onChange({
      ...value,
      positionIds: on ? [...value.positionIds, id] : value.positionIds.filter((x) => x !== id),
    });
  return (
    <div className="grid gap-1 sm:grid-cols-2">
      {positions.map((p) => (
        <Checkbox
          key={p.id}
          id={`pos-${p.id}`}
          checked={value.positionIds.includes(p.id)}
          onChange={(e) => toggle(p.id, e.target.checked)}
          label={
            <span>
              {p.name} <span className="text-sm text-text-muted">({p.permissions.length} permissions)</span>
            </span>
          }
        />
      ))}
    </div>
  );
}

// ---- 2. permission customization --------------------------------------------

export function PermissionsSection({
  catalogue,
  value,
  onChange,
  preview,
}: {
  catalogue: Catalogue;
  value: AccessConfigInput;
  onChange: (v: AccessConfigInput) => void;
  preview: ExplainedPermission[] | undefined;
}) {
  const [onlyCustom, setOnlyCustom] = useState(false);
  const byKey = useMemo(() => new Map<string, ExplainedPermission>(preview?.map((p) => [p.key, p])), [preview]);
  const groups = groupByModule(grantable(catalogue));

  const set = (key: string, state: string) => {
    const overrides = { ...value.overrides };
    if (state === 'INHERIT') delete overrides[key];
    else overrides[key] = state as 'GRANT' | 'DENY';
    onChange({ ...value, overrides });
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-text-muted">
        Everything starts as <strong>Inherit</strong>: the user gets what their positions give. Grant or Deny
        changes one permission for this user only. Deny always wins.
      </p>
      <Checkbox
        id="only-custom"
        checked={onlyCustom}
        onChange={(e) => setOnlyCustom(e.target.checked)}
        label="Show only customized permissions"
      />
      {groups.map(([module, perms]) => {
        const rows = onlyCustom ? perms.filter((p) => value.overrides[p.key]) : perms;
        if (rows.length === 0) return null;
        const allowed = perms.filter((p) => byKey.get(p.key)?.allowed).length;
        return (
          <details key={module} className="rounded-md border border-border bg-surface" open={onlyCustom}>
            <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 px-3 text-sm font-semibold">
              <span>{catalogue.moduleLabels[module] ?? module}</span>
              <span className="text-xs font-medium text-text-muted">
                {allowed} of {perms.length} allowed
              </span>
            </summary>
            <ul className="divide-y divide-border">
              {rows.map((p) => {
                const state = value.overrides[p.key] ?? 'INHERIT';
                const explained = byKey.get(p.key);
                return (
                  <li key={p.key} className="flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className="text-sm font-medium" title={p.key}>
                        {p.label}{' '}
                        {p.sensitivity === 'HIGH' ? <Badge tone="warning">Sensitive</Badge> : null}{' '}
                        {state !== 'INHERIT' ? <Badge tone="info">Customized</Badge> : null}
                      </p>
                      <p className="text-xs text-text-muted">
                        {explained?.allowed ? 'Allowed. ' : 'Not allowed. '}
                        {sourceText(explained)}
                      </p>
                    </div>
                    <Select
                      aria-label={`${p.label}: inherit, grant or deny`}
                      className="sm:w-36"
                      value={state}
                      onChange={(e) => set(p.key, e.target.value)}
                    >
                      <option value="INHERIT">Inherit</option>
                      <option value="GRANT">Grant</option>
                      <option value="DENY">Deny</option>
                    </Select>
                  </li>
                );
              })}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

// ---- 3. outlet access per module ---------------------------------------------

/** Modules in which the user can currently do something outlet-scoped. */
function modulesInUse(catalogue: Catalogue, preview: ExplainedPermission[] | undefined): Set<string> {
  const info = new Map<string, PermissionInfo>(catalogue.permissions.map((p) => [p.key, p]));
  const out = new Set<string>();
  for (const p of preview ?? []) {
    const i = info.get(p.key);
    if (p.allowed && i?.outletScoped && i.holder !== 'IMPLICIT') out.add(i.module);
  }
  return out;
}

export function OutletsSection({
  catalogue,
  outlets,
  value,
  onChange,
  preview,
}: {
  catalogue: Catalogue;
  outlets: Outlet[];
  value: AccessConfigInput;
  onChange: (v: AccessConfigInput) => void;
  preview: ExplainedPermission[] | undefined;
}) {
  const inUse = modulesInUse(catalogue, preview);
  const entry = (m: AccessModule) => value.outletAccess.find((a) => a.module === m);
  const put = (m: AccessModule, next: { allOutlets: boolean; outletIds: string[] } | null) => {
    const rest = value.outletAccess.filter((a) => a.module !== m);
    onChange({ ...value, outletAccess: next ? [...rest, { module: m, ...next }] : rest });
  };
  const ordered = [...catalogue.modules].sort((a, b) => Number(inUse.has(b.module)) - Number(inUse.has(a.module)));

  return (
    <div className="space-y-3">
      <p className="text-sm text-text-muted">
        Outlets are set separately for each module. Sales outlets say nothing about Inventory. &quot;All
        outlets&quot; also covers outlets opened later.
      </p>
      {ordered.map(({ module, label }) => {
        const e = entry(module);
        const used = inUse.has(module);
        const missing = used && (!e || (!e.allOutlets && e.outletIds.length === 0));
        return (
          <div key={module} className={used ? 'rounded-md border border-border p-3' : 'rounded-md border border-dashed border-border p-3 opacity-80'}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold">
                {label} {!used ? <span className="font-normal text-text-muted">(no permissions here)</span> : null}
              </p>
              <Checkbox
                id={`all-${module}`}
                checked={e?.allOutlets ?? false}
                onChange={(ev) => put(module, ev.target.checked ? { allOutlets: true, outletIds: [] } : null)}
                label="All outlets"
              />
            </div>
            {!e?.allOutlets ? (
              <div className="mt-1 flex flex-wrap gap-x-4">
                {outlets.map((o) => (
                  <Checkbox
                    key={o.id}
                    id={`${module}-${o.id}`}
                    checked={e?.outletIds.includes(o.id) ?? false}
                    onChange={(ev) => {
                      const ids = new Set(e?.outletIds ?? []);
                      if (ev.target.checked) ids.add(o.id);
                      else ids.delete(o.id);
                      put(module, ids.size ? { allOutlets: false, outletIds: [...ids] } : null);
                    }}
                    label={o.name}
                  />
                ))}
              </div>
            ) : null}
            {missing ? (
              <p className="mt-1 text-sm text-warning">This user has {label} permissions but no {label} outlets, so they cannot use them.</p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

// ---- 4. summary ----------------------------------------------------------------

export function AccessSummary({
  catalogue,
  positions,
  outlets,
  value,
  preview,
  loading,
}: {
  catalogue: Catalogue;
  positions: Position[];
  outlets: Outlet[];
  value: AccessConfigInput;
  preview: ExplainedPermission[] | undefined;
  loading?: boolean;
}) {
  if (loading || !preview) return <Skeleton className="h-32" />;
  const info = new Map<string, PermissionInfo>(catalogue.permissions.map((p) => [p.key, p]));
  const allowed = preview.filter((p) => p.allowed && info.get(p.key)?.holder !== 'IMPLICIT');
  const modules = groupByModule(allowed.map((p) => info.get(p.key)!).filter(Boolean));
  const customized = Object.entries(value.overrides);
  const inUse = modulesInUse(catalogue, preview);
  const outletName = new Map(outlets.map((o) => [o.id, o.name]));
  const missingOutlets = [...inUse].filter((m) => {
    const e = value.outletAccess.find((a) => a.module === m);
    return !e || (!e.allOutlets && e.outletIds.length === 0);
  });
  const missingReads = allowed.flatMap((p) =>
    (info.get(p.key)?.requires ?? [])
      .filter((r) => !preview.find((x) => x.key === r)?.allowed)
      .map((r) => `${info.get(p.key)?.label} without ${info.get(r)?.label ?? r}`),
  );

  return (
    <dl className="grid gap-3 text-sm">
      <div>
        <dt className="font-semibold">Positions</dt>
        <dd>{value.positionIds.map((id) => positions.find((p) => p.id === id)?.name ?? id).join(', ') || 'None'}</dd>
      </div>
      <div>
        <dt className="font-semibold">Can use</dt>
        <dd>
          {modules.length === 0
            ? 'Nothing yet'
            : modules.map(([m, ps]) => `${catalogue.moduleLabels[m] ?? m} (${ps.length})`).join(', ')}
        </dd>
      </div>
      <div>
        <dt className="font-semibold">Customized for this user</dt>
        <dd>
          {customized.length === 0
            ? 'Nothing, everything is inherited'
            : customized.map(([k, e]) => `${e === 'GRANT' ? 'Granted' : 'Denied'}: ${info.get(k)?.label ?? k}`).join('; ')}
        </dd>
      </div>
      <div>
        <dt className="font-semibold">Outlets by module</dt>
        <dd>
          {value.outletAccess.length === 0
            ? 'None'
            : value.outletAccess
                .map(
                  (a) =>
                    `${catalogue.moduleLabels[a.module] ?? a.module}: ${
                      a.allOutlets ? 'All outlets' : a.outletIds.map((id) => outletName.get(id) ?? 'Unknown').join(', ')
                    }`,
                )
                .join('; ')}
        </dd>
      </div>
      {missingOutlets.length > 0 || missingReads.length > 0 ? (
        <div className="rounded-md border border-warning/40 bg-warning-bg p-3 text-warning">
          <dt className="font-semibold">Check before saving</dt>
          {missingOutlets.map((m) => (
            <dd key={m}>{catalogue.moduleLabels[m]} permissions have no outlets.</dd>
          ))}
          {missingReads.slice(0, 6).map((t) => (
            <dd key={t}>{t}.</dd>
          ))}
        </div>
      ) : null}
    </dl>
  );
}
