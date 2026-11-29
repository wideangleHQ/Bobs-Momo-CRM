'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { Pagination } from '@/components/ui/pagination';
import { Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useCan } from '@/lib/auth';
import { errorMessage } from '@/lib/api';
import { relative } from '@/lib/format';
import { accessKeys, listDashboardUsers } from '@/features/admin/access-api';
import { UserActions, accessLabel, statusTone } from '@/features/admin/user-actions';

export default function AdminUsersPage() {
  const can = useCan();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);

  const filters = { search: search.trim() || undefined, status: status || undefined, page, pageSize: 25 };
  const query = useQuery({ queryKey: accessKeys.users(filters), queryFn: () => listDashboardUsers(filters) });

  return (
    <div className="space-y-4">
      <PageHeader
        title="User Management"
        description="Dashboard accounts, their positions and their status."
        backHref="/admin"
        actions={
          can('admin.user.create') ? (
            <Link href="/admin/users/new">
              <Button>Create user</Button>
            </Link>
          ) : null
        }
      />

      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          aria-label="Search by username or position"
          placeholder="Search username or position"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} className="sm:w-44">
          <option value="">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="DISABLED">Disabled</option>
        </Select>
      </div>

      {query.isLoading ? (
        <Skeleton className="h-48" />
      ) : query.isError ? (
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      ) : (query.data?.data.length ?? 0) === 0 ? (
        <EmptyState title="No users match" description="Try a different search." />
      ) : (
        <Card className="divide-y divide-border p-0">
          {query.data!.data.map((u) => (
            <div key={u.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <Link href={`/admin/users/${u.id}`} className="font-semibold hover:underline">
                  {u.username}
                </Link>{' '}
                <Badge tone={statusTone(u.status)}>{u.status === 'ACTIVE' ? 'Active' : 'Disabled'}</Badge>
                {u.mustReset ? <Badge tone="info">Must change password</Badge> : null}
                <p className="truncate text-sm text-text-muted">{accessLabel(u)}</p>
                <p className="text-xs text-text-muted">
                  Last sign-in: {u.lastLoginAt ? relative(u.lastLoginAt) : 'never'}
                </p>
              </div>
              <UserActions user={u} />
            </div>
          ))}
        </Card>
      )}

      {query.data ? (
        <Pagination
          page={query.data.meta.page}
          pageSize={query.data.meta.pageSize}
          total={query.data.meta.total}
          onPageChange={setPage}
        />
      ) : null}
    </div>
  );
}
