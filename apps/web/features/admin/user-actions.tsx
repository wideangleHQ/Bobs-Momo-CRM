'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { FieldMessage } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useCan, useSession } from '@/lib/auth';
import { errorMessage } from '@/lib/api';
import {
  accessKeys,
  disableDashboardUser,
  reactivateDashboardUser,
  resetDashboardPassword,
  type DashboardUser,
} from './access-api';
import { CredentialOnce } from './credential-once';

export function statusTone(status: string): 'success' | 'danger' | 'warning' {
  return status === 'ACTIVE' ? 'success' : status === 'DISABLED' ? 'danger' : 'warning';
}

export function accessLabel(u: DashboardUser): string {
  if (u.systemRole === 'OWNER') return 'Owner';
  if (u.systemRole === 'ADMIN') return 'Admin';
  if (!u.accessManaged && u.roleKey) return `Old role: ${u.roleKey.replace(/_/g, ' ').toLowerCase()}`;
  return u.positions.map((p) => p.name).join(', ') || 'No position';
}

/**
 * What the signed-in Owner or Admin may do to `target`. The server enforces
 * the same rules; this only hides buttons that would be refused.
 */
export function useManageRules(target: DashboardUser) {
  const { user } = useSession();
  const can = useCan();
  const self = user?.id === target.id;
  const protectedTarget =
    target.systemRole === 'OWNER' || (target.systemRole === 'ADMIN' && user?.systemRole !== 'OWNER');
  return {
    canReset: can('auth.password.reset_other') && !self && !protectedTarget,
    canDisable: can('admin.user.disable') && !self && !protectedTarget && target.systemRole !== 'OWNER',
    canEdit: can('admin.user.update') && !protectedTarget,
  };
}

export function UserActions({ user, showView = true }: { user: DashboardUser; showView?: boolean }) {
  const rules = useManageRules(user);
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<'reset' | 'status' | null>(null);
  const [reason, setReason] = useState('');
  const [temp, setTemp] = useState('');
  const [shown, setShown] = useState<{ username: string; temporaryPassword: string } | null>(null);

  const done = () => {
    setDialog(null);
    setReason('');
    setTemp('');
    void queryClient.invalidateQueries({ queryKey: accessKeys.all() });
  };

  const reset = useMutation({
    mutationFn: () => resetDashboardPassword(user.id, reason.trim(), temp || undefined),
    onSuccess: (r) => {
      setShown({ username: user.username, temporaryPassword: r.temporaryPassword });
      done();
    },
  });
  const toggle = useMutation({
    mutationFn: () =>
      user.status === 'ACTIVE'
        ? disableDashboardUser(user.id, reason.trim())
        : reactivateDashboardUser(user.id, reason.trim()),
    onSuccess: done,
  });

  const active = user.status === 'ACTIVE';
  const reasonOk = reason.trim().length >= 3;

  return (
    <div className="flex flex-wrap gap-2">
      {showView ? (
        <Link href={`/admin/users/${user.id}`}>
          <Button size="sm" variant="secondary">
            {rules.canEdit ? 'View / Edit' : 'View'}
          </Button>
        </Link>
      ) : null}
      {rules.canReset ? (
        <Button size="sm" variant="secondary" onClick={() => setDialog('reset')}>
          Reset password
        </Button>
      ) : null}
      {rules.canDisable ? (
        <Button size="sm" variant={active ? 'danger' : 'secondary'} onClick={() => setDialog('status')}>
          {active ? 'Disable' : 'Reactivate'}
        </Button>
      ) : null}

      <Dialog
        open={dialog === 'reset'}
        onClose={() => setDialog(null)}
        title={`Reset password for ${user.username}`}
        description="Their current sessions end at once and they must choose a new password at the next sign-in."
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button pending={reset.isPending} disabled={!reasonOk || (temp !== '' && temp.length < 8)} onClick={() => reset.mutate()}>
              Reset password
            </Button>
          </div>
        }
      >
        <div className="space-y-3 p-4">
          <div>
            <Label htmlFor="reset-temp">Temporary password</Label>
            <Input
              id="reset-temp"
              autoComplete="off"
              value={temp}
              onChange={(e) => setTemp(e.target.value)}
              placeholder="Leave empty to generate one"
            />
            <p className="mt-1 text-xs text-text-muted">At least 8 characters. Used once, then the user must change it.</p>
          </div>
          <div>
            <Label htmlFor="reset-reason">Reason</Label>
            <Input id="reset-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Forgot password" />
          </div>
          <FieldMessage error={reset.isError ? errorMessage(reset.error) : undefined} />
        </div>
      </Dialog>

      <Dialog
        open={dialog === 'status'}
        onClose={() => setDialog(null)}
        title={active ? `Disable ${user.username}?` : `Reactivate ${user.username}?`}
        description={
          active
            ? 'They are signed out at once and cannot sign in. Their positions, permissions and history are kept.'
            : 'They can sign in again with their existing password and the access they had before.'
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDialog(null)}>
              Cancel
            </Button>
            <Button variant={active ? 'danger' : 'primary'} pending={toggle.isPending} disabled={!reasonOk} onClick={() => toggle.mutate()}>
              {active ? 'Disable' : 'Reactivate'}
            </Button>
          </div>
        }
      >
        <div className="space-y-3 p-4">
          <Label htmlFor="status-reason">Reason</Label>
          <Input id="status-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          <FieldMessage error={toggle.isError ? errorMessage(toggle.error) : undefined} />
        </div>
      </Dialog>

      {shown ? (
        <Dialog open onClose={() => setShown(null)} title="Temporary password">
          <div className="p-4">
            <CredentialOnce credential={shown} onDone={() => setShown(null)} />
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
