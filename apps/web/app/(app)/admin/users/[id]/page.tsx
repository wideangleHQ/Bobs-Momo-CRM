'use client';

import { use, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AccessConfigInput } from '@bobs-momo/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ErrorState } from '@/components/ui/error-state';
import { FieldMessage } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs } from '@/components/ui/tabs';
import { useToast } from '@/components/ui/toast';
import { errorMessage } from '@/lib/api';
import { relative } from '@/lib/format';
import { accessKeys, getUserAccess, setUserAccess, updateDashboardUser } from '@/features/admin/access-api';
import {
  AccessSummary,
  OutletsSection,
  PermissionsSection,
  PositionsSection,
  useAccessData,
  useAccessPreview,
} from '@/features/admin/access-editor';
import { UserActions, accessLabel, statusTone, useManageRules } from '@/features/admin/user-actions';

type Tab = 'summary' | 'positions' | 'permissions' | 'outlets' | 'account';

export default function UserDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const created = useSearchParams().get('created') === '1';
  const queryClient = useQueryClient();
  const toast = useToast();
  const data = useAccessData();
  const query = useQuery({ queryKey: accessKeys.userAccess(id), queryFn: () => getUserAccess(id) });
  const [tab, setTab] = useState<Tab>('summary');
  const [draft, setDraft] = useState<AccessConfigInput | null>(null);
  const [email, setEmail] = useState('');

  useEffect(() => {
    if (query.data) {
      setDraft(query.data.access);
      setEmail(query.data.user.email ?? '');
    }
  }, [query.data]);

  const changed = Boolean(draft && query.data && JSON.stringify(draft) !== JSON.stringify(query.data.access));
  const preview = useAccessPreview(draft ?? { positionIds: [], overrides: {}, outletAccess: [] }, Boolean(draft) && changed);
  const explained = changed ? preview.data?.permissions : query.data?.permissions;

  const save = useMutation({
    mutationFn: () => setUserAccess(id, query.data!.user.version, draft!),
    onSuccess: (next) => {
      queryClient.setQueryData(accessKeys.userAccess(id), next);
      void queryClient.invalidateQueries({ queryKey: accessKeys.all() });
      toast.success('Access saved. It applies on their next request.');
    },
  });
  const saveAccount = useMutation({
    mutationFn: () => updateDashboardUser(id, { email: email.trim() || null }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: accessKeys.all() });
      toast.success('Account details saved.');
    },
  });

  if (query.isLoading || data.loading) return <Skeleton className="h-64" />;
  if (query.isError || !query.data || !data.catalogue) return <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />;

  const { user, fullAccess } = query.data;
  return (
    <UserDetail
      created={created}
      user={user}
      fullAccess={fullAccess}
      tab={tab}
      setTab={setTab}
      draft={draft}
      setDraft={setDraft}
      changed={changed}
      explained={explained}
      previewLoading={changed && preview.isLoading}
      data={data}
      save={() => save.mutate()}
      saving={save.isPending}
      saveError={save.isError ? errorMessage(save.error) : undefined}
      reset={() => setDraft(query.data.access)}
      email={email}
      setEmail={setEmail}
      saveAccount={() => saveAccount.mutate()}
      savingAccount={saveAccount.isPending}
      accountError={saveAccount.isError ? errorMessage(saveAccount.error) : undefined}
    />
  );
}

function UserDetail(props: {
  created: boolean;
  user: Awaited<ReturnType<typeof getUserAccess>>['user'];
  fullAccess: boolean;
  tab: Tab;
  setTab: (t: Tab) => void;
  draft: AccessConfigInput | null;
  setDraft: (v: AccessConfigInput) => void;
  changed: boolean;
  explained: Awaited<ReturnType<typeof getUserAccess>>['permissions'] | undefined;
  previewLoading: boolean;
  data: ReturnType<typeof useAccessData>;
  save: () => void;
  saving: boolean;
  saveError?: string;
  reset: () => void;
  email: string;
  setEmail: (v: string) => void;
  saveAccount: () => void;
  savingAccount: boolean;
  accountError?: string;
}) {
  const { user, data, draft } = props;
  const rules = useManageRules(user);
  const editable = rules.canEdit && !user.systemRole;
  const catalogue = data.catalogue!;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title={user.username} description={accessLabel(user)} backHref="/admin/users" />

      {props.created ? (
        <Card className="border-success/40 bg-success-bg p-3 text-sm">
          Account created. Give the user their username and the temporary password you set; they must change it at
          their first sign-in.
        </Card>
      ) : null}

      <Card className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1 text-sm">
          <p>
            <Badge tone={statusTone(user.status)}>{user.status === 'ACTIVE' ? 'Active' : 'Disabled'}</Badge>{' '}
            {user.mustReset ? <Badge tone="info">Must change password</Badge> : null}
          </p>
          <p className="text-text-muted">Last sign-in: {user.lastLoginAt ? relative(user.lastLoginAt) : 'never'}</p>
          {!user.accessManaged && !user.systemRole ? (
            <p className="text-warning">
              Still on the old role. Saving access below moves this account to positions and outlet access.
            </p>
          ) : null}
        </div>
        <UserActions user={user} showView={false} />
      </Card>

      {props.fullAccess ? (
        <Card className="p-4 text-sm">
          {user.systemRole === 'OWNER' ? 'Owner' : 'Admin'}: full access to every module at every outlet. Positions,
          permissions and outlet access do not apply.
        </Card>
      ) : (
        <>
          <Tabs
            value={props.tab}
            onChange={(k) => props.setTab(k as Tab)}
            tabs={[
              { key: 'summary', label: 'Summary' },
              { key: 'positions', label: 'Positions' },
              { key: 'permissions', label: 'Permissions' },
              { key: 'outlets', label: 'Outlet access' },
              { key: 'account', label: 'Account' },
            ]}
          />
          <Card className="space-y-4 p-4">
            {props.tab === 'account' ? (
              <div className="space-y-3">
                <div>
                  <Label htmlFor="email">Email (optional)</Label>
                  <Input id="email" value={props.email} disabled={!rules.canEdit} onChange={(e) => props.setEmail(e.target.value)} />
                </div>
                <FieldMessage error={props.accountError} />
                {rules.canEdit ? (
                  <Button pending={props.savingAccount} onClick={props.saveAccount}>
                    Save details
                  </Button>
                ) : null}
              </div>
            ) : !draft ? (
              <Skeleton className="h-32" />
            ) : props.tab === 'summary' ? (
              <AccessSummary
                catalogue={catalogue}
                positions={data.allPositions}
                outlets={data.outlets}
                value={draft}
                preview={props.explained}
                loading={props.previewLoading}
              />
            ) : props.tab === 'positions' ? (
              <fieldset disabled={!editable}>
                <PositionsSection positions={data.positions} value={draft} onChange={props.setDraft} />
              </fieldset>
            ) : props.tab === 'permissions' ? (
              <fieldset disabled={!editable}>
                <PermissionsSection catalogue={catalogue} value={draft} onChange={props.setDraft} preview={props.explained} />
              </fieldset>
            ) : (
              <fieldset disabled={!editable}>
                <OutletsSection catalogue={catalogue} outlets={data.outlets} value={draft} onChange={props.setDraft} preview={props.explained} />
              </fieldset>
            )}

            {editable && props.changed && props.tab !== 'account' ? (
              <div className="flex flex-col gap-2 border-t border-border pt-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-text-muted">Unsaved changes. Review the Summary tab, then save.</p>
                <FieldMessage error={props.saveError} />
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={props.reset}>
                    Discard
                  </Button>
                  <Button pending={props.saving} onClick={props.save}>
                    Save access
                  </Button>
                </div>
              </div>
            ) : null}
          </Card>
        </>
      )}
    </div>
  );
}
