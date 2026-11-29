'use client';

import { use, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PermissionInfo } from '@bobs-momo/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog } from '@/components/ui/dialog';
import { ErrorState } from '@/components/ui/error-state';
import { FieldMessage } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import {
  accessKeys,
  archivePosition,
  deletePosition,
  getCatalogue,
  getPosition,
  reactivatePosition,
  setPositionPermissions,
  updatePosition,
} from '@/features/admin/access-api';

export default function PositionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const can = useCan();
  const editable = can('admin.user.assign_role');
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();
  const catalogue = useQuery({ queryKey: accessKeys.catalogue(), queryFn: getCatalogue, staleTime: Infinity });
  const query = useQuery({ queryKey: accessKeys.position(id), queryFn: () => getPosition(id) });

  const [keys, setKeys] = useState<Set<string>>(new Set());
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [confirm, setConfirm] = useState<'save' | 'archive' | 'delete' | null>(null);

  useEffect(() => {
    if (query.data) {
      setKeys(new Set(query.data.permissions));
      setName(query.data.name);
      setDescription(query.data.description ?? '');
    }
  }, [query.data]);

  const groups = useMemo(() => {
    const map = new Map<string, PermissionInfo[]>();
    for (const p of catalogue.data?.permissions ?? []) {
      if (p.holder !== 'GRANTABLE' && p.holder !== 'SELF_FALLBACK') continue;
      map.set(p.module, [...(map.get(p.module) ?? []), p]);
    }
    return [...map];
  }, [catalogue.data]);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: accessKeys.all() });
  const permsChanged = Boolean(query.data && [...keys].sort().join() !== [...query.data.permissions].sort().join());

  const savePerms = useMutation({
    mutationFn: () => setPositionPermissions(id, [...keys], query.data!.version),
    onSuccess: (p) => {
      queryClient.setQueryData(accessKeys.position(id), p);
      refresh();
      setConfirm(null);
      toast.success('Permissions saved. Holders get the change on their next request.');
    },
  });
  const saveDetails = useMutation({
    mutationFn: () => updatePosition(id, { name: name.trim(), description: description.trim() || null, version: query.data!.version }),
    onSuccess: (p) => {
      queryClient.setQueryData(accessKeys.position(id), p);
      refresh();
      toast.success('Position saved.');
    },
  });
  const status = useMutation({
    mutationFn: () => (query.data!.status === 'ACTIVE' ? archivePosition(id) : reactivatePosition(id)),
    onSuccess: (p) => {
      queryClient.setQueryData(accessKeys.position(id), p);
      refresh();
      setConfirm(null);
    },
  });
  const remove = useMutation({
    mutationFn: () => deletePosition(id),
    onSuccess: () => {
      refresh();
      router.replace('/admin/positions');
    },
  });

  if (query.isLoading || catalogue.isLoading) return <Skeleton className="h-64" />;
  if (query.isError || !query.data || !catalogue.data) {
    return <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />;
  }
  const p = query.data;
  const holders = p.holders ?? [];
  const toggle = (key: string, on: boolean) =>
    setKeys((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader
        title={p.name}
        description={p.status === 'ARCHIVED' ? 'Archived: gives no permissions to anyone.' : `${p.holderCount} ${p.holderCount === 1 ? 'user holds' : 'users hold'} this position`}
        backHref="/admin/positions"
      />

      <Card className="space-y-3 p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="name">Name</Label>
            <Input id="name" value={name} disabled={!editable} onChange={(e) => setName(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="desc">Description</Label>
            <Input id="desc" value={description} disabled={!editable} onChange={(e) => setDescription(e.target.value)} />
          </div>
        </div>
        <FieldMessage error={saveDetails.isError ? errorMessage(saveDetails.error) : undefined} />
        {editable ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" pending={saveDetails.isPending} disabled={name.trim().length < 2} onClick={() => saveDetails.mutate()}>
              Save name
            </Button>
            <Button variant={p.status === 'ACTIVE' ? 'danger' : 'secondary'} onClick={() => setConfirm('archive')}>
              {p.status === 'ACTIVE' ? 'Archive' : 'Reactivate'}
            </Button>
            {p.deletable ? (
              <Button variant="danger" onClick={() => setConfirm('delete')}>
                Delete
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>

      <Card className="space-y-3 p-4">
        <h2 className="text-base font-semibold">Baseline permissions</h2>
        <p className="text-sm text-text-muted">
          Everyone holding this position gets these. Outlets are set per user, not here.
        </p>
        {groups.map(([module, perms]) => {
          const all = perms.every((x) => keys.has(x.key));
          return (
            <details key={module} className="rounded-md border border-border">
              <summary className="flex min-h-11 cursor-pointer items-center justify-between px-3 text-sm font-semibold">
                <span>{catalogue.data.moduleLabels[module] ?? module}</span>
                <span className="text-xs font-medium text-text-muted">
                  {perms.filter((x) => keys.has(x.key)).length} of {perms.length}
                </span>
              </summary>
              <fieldset disabled={!editable} className="px-3 pb-2">
                <Checkbox
                  id={`all-${module}`}
                  checked={all}
                  onChange={(e) => perms.forEach((x) => toggle(x.key, e.target.checked))}
                  label={<span className="text-sm font-medium">{all ? 'Clear all' : 'Select all'}</span>}
                />
                {perms.map((x) => (
                  <Checkbox
                    key={x.key}
                    id={x.key}
                    checked={keys.has(x.key)}
                    onChange={(e) => toggle(x.key, e.target.checked)}
                    label={
                      <span className="text-sm" title={x.key}>
                        {x.label} {x.sensitivity === 'HIGH' ? <Badge tone="warning">Sensitive</Badge> : null}
                      </span>
                    }
                  />
                ))}
              </fieldset>
            </details>
          );
        })}
        {editable && permsChanged ? (
          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button variant="secondary" onClick={() => setKeys(new Set(p.permissions))}>
              Discard
            </Button>
            <Button onClick={() => (p.holderCount > 0 ? setConfirm('save') : savePerms.mutate())} pending={savePerms.isPending}>
              Save permissions
            </Button>
          </div>
        ) : null}
        <FieldMessage error={savePerms.isError ? errorMessage(savePerms.error) : undefined} />
      </Card>

      <Card className="space-y-2 p-4">
        <h2 className="text-base font-semibold">Users holding it</h2>
        {holders.length === 0 ? (
          <p className="text-sm text-text-muted">Nobody yet.</p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {holders.map((h) => (
              <li key={h.id}>
                <Link href={`/admin/users/${h.id}`} className="text-sm underline">
                  {h.username}
                </Link>
                {h.status !== 'ACTIVE' ? <span className="text-xs text-text-muted"> (disabled)</span> : null}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Dialog
        open={confirm === 'save'}
        onClose={() => setConfirm(null)}
        title="Change access for everyone holding this position?"
        description={`${p.holderCount} ${p.holderCount === 1 ? 'user' : 'users'} will gain or lose these permissions on their next request. Individual Grant and Deny settings are kept.`}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button pending={savePerms.isPending} onClick={() => savePerms.mutate()}>
              Save for everyone
            </Button>
          </div>
        }
      />
      <Dialog
        open={confirm === 'archive'}
        onClose={() => setConfirm(null)}
        title={p.status === 'ACTIVE' ? `Archive ${p.name}?` : `Reactivate ${p.name}?`}
        description={
          p.status === 'ACTIVE'
            ? `It stops giving permissions at once.${holders.length ? ` Held by: ${holders.map((h) => h.username).join(', ')}. Reassign them first if they still need this access.` : ''}`
            : 'Everyone still holding it gets its permissions back on their next request.'
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button variant={p.status === 'ACTIVE' ? 'danger' : 'primary'} pending={status.isPending} onClick={() => status.mutate()}>
              {p.status === 'ACTIVE' ? 'Archive' : 'Reactivate'}
            </Button>
          </div>
        }
      />
      <Dialog
        open={confirm === 'delete'}
        onClose={() => setConfirm(null)}
        title={`Delete ${p.name}?`}
        description="It has never been assigned, so nothing depends on it. This cannot be undone."
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button variant="danger" pending={remove.isPending} onClick={() => remove.mutate()}>
              Delete
            </Button>
          </div>
        }
      >
        <div className="p-4">
          <FieldMessage error={remove.isError ? errorMessage(remove.error) : undefined} />
        </div>
      </Dialog>
    </div>
  );
}
