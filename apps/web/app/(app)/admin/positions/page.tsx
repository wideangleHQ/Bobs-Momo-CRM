'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { FieldMessage } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { accessKeys, createPosition, listPositions } from '@/features/admin/access-api';

export default function PositionsPage() {
  const can = useCan();
  const router = useRouter();
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: accessKeys.positions(), queryFn: listPositions });
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');

  const create = useMutation({
    mutationFn: () => createPosition({ name: name.trim(), description: description.trim() || null }),
    onSuccess: (p) => {
      void queryClient.invalidateQueries({ queryKey: accessKeys.all() });
      router.push(`/admin/positions/${p.id}`);
    },
  });

  return (
    <div className="space-y-4">
      <PageHeader
        title="Positions"
        description="Job titles and the permissions each one gives. A user can hold several."
        backHref="/admin"
        actions={can('admin.user.assign_role') ? <Button onClick={() => setOpen(true)}>Create position</Button> : null}
      />

      {query.isLoading ? (
        <Skeleton className="h-40" />
      ) : query.isError ? (
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      ) : (query.data?.length ?? 0) === 0 ? (
        <EmptyState title="No positions yet" description="Create one, give it permissions, then assign it to users." />
      ) : (
        <Card className="divide-y divide-border p-0">
          {query.data!.map((p) => (
            <Link key={p.id} href={`/admin/positions/${p.id}`} className="flex items-center justify-between gap-2 p-3 hover:bg-surface-muted">
              <div className="min-w-0">
                <p className="font-semibold">
                  {p.name} {p.status === 'ARCHIVED' ? <Badge tone="neutral">Archived</Badge> : null}
                </p>
                <p className="truncate text-sm text-text-muted">{p.description ?? `${p.permissions.length} permissions`}</p>
              </div>
              <p className="shrink-0 text-sm text-text-muted">
                {p.holderCount} {p.holderCount === 1 ? 'user' : 'users'}
              </p>
            </Link>
          ))}
        </Card>
      )}

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Create position"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button pending={create.isPending} disabled={name.trim().length < 2} onClick={() => create.mutate()}>
              Create
            </Button>
          </div>
        }
      >
        <div className="space-y-3 p-4">
          <div>
            <Label htmlFor="pos-name">Name</Label>
            <Input id="pos-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Store Manager" />
          </div>
          <div>
            <Label htmlFor="pos-desc">Description (optional)</Label>
            <Input id="pos-desc" value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          <FieldMessage error={create.isError ? errorMessage(create.error) : undefined} hint="A new position gives no permissions until you choose them." />
        </div>
      </Dialog>
    </div>
  );
}
