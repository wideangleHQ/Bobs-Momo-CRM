import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from '@/lib/api';
import type { AccessConfigInput, AccessModule, PermissionInfo } from '@bobs-momo/shared';

/**
 * User Management and Positions (Amendment 1.3). Every call here is Owner/Admin
 * only on the server; the screens that use them are hidden from everyone else.
 */

export interface PositionRef {
  id: string;
  name: string;
  status: 'ACTIVE' | 'ARCHIVED';
}

export interface DashboardUser {
  id: string;
  username: string;
  email: string | null;
  status: 'ACTIVE' | 'SUSPENDED' | 'DISABLED';
  systemRole: 'OWNER' | 'ADMIN' | null;
  roleKey: string | null;
  accessManaged: boolean;
  version: number;
  positions: PositionRef[];
  mustReset: boolean;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  employeeId: string | null;
  fullName: string | null;
  createdAt: string;
}

export interface DashboardUserList {
  data: DashboardUser[];
  meta: { page: number; pageSize: number; total: number };
}

export type PermissionSource = 'SYSTEM' | 'LEGACY_ROLE' | 'POSITIONS' | 'GRANT' | 'DENY' | 'NONE' | 'IMPLICIT';

export interface ExplainedPermission {
  key: string;
  allowed: boolean;
  source: PermissionSource;
  fromPositions: string[];
  override: 'GRANT' | 'DENY' | null;
}

export interface UserAccess {
  user: DashboardUser;
  fullAccess: boolean;
  access: AccessConfigInput;
  permissions: ExplainedPermission[];
}

export interface Catalogue {
  modules: Array<{ module: AccessModule; label: string }>;
  moduleLabels: Record<string, string>;
  permissions: PermissionInfo[];
}

export interface Position {
  id: string;
  name: string;
  description: string | null;
  status: 'ACTIVE' | 'ARCHIVED';
  version: number;
  holderCount: number;
  deletable: boolean;
  permissions: string[];
  createdAt: string;
  updatedAt: string;
  holders?: Array<{ id: string; username: string; status: string }>;
}

const root = ['admin', 'access'] as const;
export const accessKeys = {
  all: () => root,
  catalogue: () => [...root, 'catalogue'] as const,
  users: (f: Record<string, string | number | undefined>) => [...root, 'users', f] as const,
  user: (id: string) => [...root, 'user', id] as const,
  userAccess: (id: string) => [...root, 'user-access', id] as const,
  positions: () => [...root, 'positions'] as const,
  position: (id: string) => [...root, 'position', id] as const,
};

function qs(f: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const getCatalogue = () => apiGet<Catalogue>('/admin/access/catalogue');
export const previewAccess = (access: AccessConfigInput) =>
  apiPost<{ permissions: ExplainedPermission[] }>('/admin/access/preview', access);

export const listDashboardUsers = (f: { search?: string; status?: string; page?: number; pageSize?: number }) =>
  apiGet<DashboardUserList>(`/admin/users${qs(f)}`);
export const getUserAccess = (id: string) => apiGet<UserAccess>(`/admin/users/${id}/access`);
export const createDashboardUser = (body: { username: string; temporaryPassword: string; access: AccessConfigInput }) =>
  apiPost<DashboardUser>('/admin/users', body);
export const updateDashboardUser = (id: string, body: { username?: string; email?: string | null }) =>
  apiPatch<DashboardUser>(`/admin/users/${id}`, body);
export const setUserAccess = (id: string, version: number, access: AccessConfigInput) =>
  apiPut<UserAccess>(`/admin/users/${id}/access`, { version, access });
export const disableDashboardUser = (id: string, reason: string) =>
  apiPost<DashboardUser>(`/admin/users/${id}/disable`, { reason });
export const reactivateDashboardUser = (id: string, reason: string) =>
  apiPost<DashboardUser>(`/admin/users/${id}/reactivate`, { reason });
export const resetDashboardPassword = (userId: string, reason: string, temporaryPassword?: string) =>
  apiPost<{ username: string; temporaryPassword: string }>('/auth/admin/reset-password', {
    userId,
    reason,
    ...(temporaryPassword ? { temporaryPassword } : {}),
  });

export const listPositions = () => apiGet<Position[]>('/admin/positions');
export const getPosition = (id: string) => apiGet<Position>(`/admin/positions/${id}`);
export const createPosition = (body: { name: string; description?: string | null }) =>
  apiPost<Position>('/admin/positions', body);
export const updatePosition = (id: string, body: { name: string; description?: string | null; version: number }) =>
  apiPatch<Position>(`/admin/positions/${id}`, body);
export const setPositionPermissions = (id: string, keys: string[], version: number) =>
  apiPut<Position>(`/admin/positions/${id}/permissions`, { keys, version });
export const archivePosition = (id: string) => apiPost<Position>(`/admin/positions/${id}/archive`);
export const reactivatePosition = (id: string) => apiPost<Position>(`/admin/positions/${id}/reactivate`);
export const deletePosition = (id: string) => apiDelete<{ id: string }>(`/admin/positions/${id}`);
