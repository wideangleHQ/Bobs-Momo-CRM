'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { AccessConfigInput } from '@bobs-momo/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FieldMessage } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/components/ui/page-header';
import { Skeleton } from '@/components/ui/skeleton';
import { errorMessage } from '@/lib/api';
import { accessKeys, createDashboardUser } from '@/features/admin/access-api';
import {
  AccessSummary,
  EMPTY_ACCESS,
  OutletsSection,
  PermissionsSection,
  PositionsSection,
  useAccessData,
  useAccessPreview,
} from '@/features/admin/access-editor';

const STEPS = ['Account', 'Positions', 'Permissions', 'Outlet access', 'Summary'] as const;
const USERNAME = /^[a-z0-9._-]{3,40}$/;

export default function CreateUserPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const data = useAccessData();
  const [step, setStep] = useState(0);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [access, setAccess] = useState<AccessConfigInput>(EMPTY_ACCESS);
  const preview = useAccessPreview(access, step > 0);

  const normalized = username.trim().toLowerCase();
  const accountErrors = {
    username: normalized && !USERNAME.test(normalized) ? '3 to 40 letters, digits, dot, dash or underscore' : undefined,
    password: password && password.length < 8 ? 'At least 8 characters' : undefined,
  };
  const accountOk = USERNAME.test(normalized) && password.length >= 8;
  const givesSomething = access.positionIds.length > 0 || Object.values(access.overrides).includes('GRANT');

  const create = useMutation({
    mutationFn: () => createDashboardUser({ username: normalized, temporaryPassword: password, access }),
    onSuccess: (user) => {
      void queryClient.invalidateQueries({ queryKey: accessKeys.all() });
      router.replace(`/admin/users/${user.id}?created=1`);
    },
  });

  const canNext = step === 0 ? accountOk : true;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title="Create user" description="A dashboard account. Employees are managed separately." backHref="/admin/users" />

      <ol className="flex flex-wrap gap-2 text-xs font-semibold" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li
            key={s}
            aria-current={i === step ? 'step' : undefined}
            className={i === step ? 'rounded-full bg-primary px-3 py-1 text-primary-fg' : 'rounded-full bg-surface-muted px-3 py-1 text-text-muted'}
          >
            {i + 1}. {s}
          </li>
        ))}
      </ol>

      <Card className="space-y-4 p-4">
        {data.loading || !data.catalogue ? (
          <Skeleton className="h-40" />
        ) : step === 0 ? (
          <div className="space-y-4">
            <div>
              <Label htmlFor="username">Username</Label>
              <Input
                id="username"
                autoComplete="off"
                autoCapitalize="none"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                invalid={Boolean(accountErrors.username)}
                placeholder="e.g. rakesh.ops"
              />
              <FieldMessage error={accountErrors.username} hint="Lower case. The user signs in with it." />
            </div>
            <div>
              <Label htmlFor="temp">Temporary password</Label>
              <Input
                id="temp"
                autoComplete="off"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                invalid={Boolean(accountErrors.password)}
              />
              <FieldMessage
                error={accountErrors.password}
                hint="Give it to the user. They must change it the first time they sign in. It is never shown again."
              />
            </div>
          </div>
        ) : step === 1 ? (
          <>
            <PositionsSection positions={data.positions} value={access} onChange={setAccess} />
            {!givesSomething ? <p className="text-sm text-text-muted">Pick at least one position (or grant a permission in the next step).</p> : null}
          </>
        ) : step === 2 ? (
          <PermissionsSection catalogue={data.catalogue} value={access} onChange={setAccess} preview={preview.data?.permissions} />
        ) : step === 3 ? (
          <OutletsSection
            catalogue={data.catalogue}
            outlets={data.outlets}
            value={access}
            onChange={setAccess}
            preview={preview.data?.permissions}
          />
        ) : (
          <>
            <p className="text-sm">
              <strong>{normalized}</strong>, must change password at first sign-in.
            </p>
            <AccessSummary
              catalogue={data.catalogue}
              positions={data.allPositions}
              outlets={data.outlets}
              value={access}
              preview={preview.data?.permissions}
              loading={preview.isLoading}
            />
          </>
        )}

        <FieldMessage error={create.isError ? errorMessage(create.error) : undefined} />

        <div className="flex justify-between gap-2">
          <Button variant="secondary" disabled={step === 0} onClick={() => setStep((s) => s - 1)}>
            Back
          </Button>
          {step < STEPS.length - 1 ? (
            <Button disabled={!canNext} onClick={() => setStep((s) => s + 1)}>
              Next
            </Button>
          ) : (
            <Button pending={create.isPending} disabled={!accountOk || !givesSomething} onClick={() => create.mutate()}>
              Create user
            </Button>
          )}
        </div>
      </Card>
    </div>
  );
}
