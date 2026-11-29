import { z } from 'zod';
import { uuidSchema } from './inventory';
import { PERMISSION_KEYS, type PermissionKey } from './permissions';

/**
 * Dashboard access control, Amendment 1.3 (book/src/14a-dashboard-access-control.md).
 *
 * The permission keys themselves stay generated from chapter 14. This file adds
 * what the new model needs to know about each key: which access module it
 * belongs to (outlet access is configured per module), whether outlet access
 * applies to it at all, and who may hold it.
 */

export const SYSTEM_ROLES = ['OWNER', 'ADMIN'] as const;
export type SystemRole = (typeof SYSTEM_ROLES)[number];

/** Modules that carry their own outlet access. */
export const ACCESS_MODULES = [
  'SALES',
  'INVENTORY',
  'PURCHASE',
  'REPORTS',
  'TASKS',
  'CRM',
  'MESSAGING',
  'WORKFORCE',
] as const;
export type AccessModule = (typeof ACCESS_MODULES)[number];

export const ACCESS_MODULE_LABELS: Record<AccessModule | 'SETTINGS' | 'ACCOUNT', string> = {
  SALES: 'Sales',
  INVENTORY: 'Inventory',
  PURCHASE: 'Purchase and suppliers',
  REPORTS: 'Reports',
  TASKS: 'Tasks and checklists',
  CRM: 'Customers and game',
  MESSAGING: 'Messages',
  WORKFORCE: 'Staff and attendance',
  SETTINGS: 'Settings',
  ACCOUNT: 'Own account',
};

/**
 * GRANTABLE      may be given by a position or a user Grant.
 * SYSTEM_ONLY    Owner/Admin only. Never grantable (user and position
 *                management, password resets, audit log, outlets, and the
 *                Owner-only employee-account actions of Amendment 1.2).
 * IMPLICIT       every active account has it, at its own account or row.
 * SELF_FALLBACK  grantable; an account that is not granted it still sees its
 *                own rows (an employee's own attendance, shifts, leave, tasks).
 */
export type PermissionHolder = 'GRANTABLE' | 'SYSTEM_ONLY' | 'IMPLICIT' | 'SELF_FALLBACK';
export type Sensitivity = 'LOW' | 'MEDIUM' | 'HIGH';

export interface PermissionInfo {
  key: PermissionKey;
  module: AccessModule | 'SETTINGS' | 'ACCOUNT';
  /** Outlet access of `module` applies. False for shared data such as the item master. */
  outletScoped: boolean;
  holder: PermissionHolder;
  sensitivity: Sensitivity;
  label: string;
  /** Usually needed alongside. Never granted automatically. */
  requires: PermissionKey[];
}

type Row = [
  label: string,
  module: PermissionInfo['module'],
  outletScoped: boolean,
  holder: PermissionHolder,
  sensitivity: Sensitivity,
  requires?: PermissionKey[],
];

const G: PermissionHolder = 'GRANTABLE';

const ROWS: Record<PermissionKey, Row> = {
  'auth.session.create': ['Sign in', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],
  'auth.password.change': ['Change own password', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],
  'auth.password.reset_other': ["Reset another user's password", 'SETTINGS', false, 'SYSTEM_ONLY', 'HIGH'],
  'admin.user.create': ['Create dashboard users', 'SETTINGS', false, 'SYSTEM_ONLY', 'HIGH'],
  'admin.user.read': ['View dashboard users', 'SETTINGS', false, 'SYSTEM_ONLY', 'MEDIUM'],
  'admin.user.update': ['Edit dashboard users and their access', 'SETTINGS', false, 'SYSTEM_ONLY', 'HIGH'],
  'admin.user.disable': ['Disable and reactivate dashboard users', 'SETTINGS', false, 'SYSTEM_ONLY', 'HIGH'],
  'admin.user.assign_role': ['Manage business positions', 'SETTINGS', false, 'SYSTEM_ONLY', 'HIGH'],
  'admin.user.assign_outlet': ['Assign outlet access', 'SETTINGS', false, 'SYSTEM_ONLY', 'HIGH'],
  'admin.audit.read': ['Read the audit log', 'SETTINGS', false, 'SYSTEM_ONLY', 'HIGH'],
  'admin.outlet.manage': ['Create and edit outlets', 'SETTINGS', false, 'SYSTEM_ONLY', 'HIGH'],
  'admin.department.manage': ['Manage departments', 'SETTINGS', false, G, 'MEDIUM'],

  'inventory.item.create': ['Create items', 'INVENTORY', false, G, 'MEDIUM', ['inventory.item.read']],
  'inventory.item.read': ['View items', 'INVENTORY', false, G, 'LOW'],
  'inventory.item.update': ['Edit items', 'INVENTORY', false, G, 'MEDIUM', ['inventory.item.read']],
  'inventory.item.deactivate': ['Deactivate items', 'INVENTORY', false, G, 'HIGH', ['inventory.item.read']],
  'inventory.category.manage': ['Manage categories', 'INVENTORY', false, G, 'MEDIUM', ['inventory.item.read']],
  'inventory.unit.manage': ['Manage units', 'INVENTORY', false, G, 'MEDIUM', ['inventory.item.read']],
  'inventory.stock.read': ['View stock', 'INVENTORY', true, G, 'LOW', ['inventory.item.read']],
  'inventory.transaction.create': ['Record stock received and issued', 'INVENTORY', true, G, 'MEDIUM', ['inventory.stock.read']],
  'inventory.transaction.read': ['View stock history', 'INVENTORY', true, G, 'LOW', ['inventory.stock.read']],
  'inventory.wastage.create': ['Record wastage', 'INVENTORY', true, G, 'MEDIUM', ['inventory.stock.read']],
  'inventory.adjustment.create': ['Adjust stock counts', 'INVENTORY', true, G, 'HIGH', ['inventory.stock.read']],
  'inventory.transfer.create': ['Transfer stock between outlets', 'INVENTORY', true, G, 'MEDIUM', ['inventory.stock.read']],
  'inventory.reorder_level.update': ['Set reorder levels', 'INVENTORY', true, G, 'MEDIUM', ['inventory.stock.read']],

  'purchase.request.create': ['Raise purchase requests', 'PURCHASE', true, G, 'MEDIUM', ['purchase.request.read']],
  'purchase.request.read': ['View purchase requests', 'PURCHASE', true, G, 'LOW'],
  'purchase.request.approve': ['Approve purchase requests', 'PURCHASE', true, G, 'HIGH', ['purchase.request.read']],
  'purchase.request.cancel': ['Cancel purchase requests', 'PURCHASE', true, G, 'MEDIUM', ['purchase.request.read']],
  'purchase.record.create': ['Record purchases', 'PURCHASE', true, G, 'MEDIUM', ['purchase.record.read', 'vendor.vendor.read']],
  'purchase.record.read': ['View purchases', 'PURCHASE', true, G, 'LOW'],
  'purchase.record.void': ['Void purchases', 'PURCHASE', true, G, 'HIGH', ['purchase.record.read']],
  'purchase.price_history.read': ['View price history', 'PURCHASE', false, G, 'LOW'],
  'vendor.vendor.create': ['Add suppliers', 'PURCHASE', false, G, 'MEDIUM', ['vendor.vendor.read']],
  'vendor.vendor.read': ['View suppliers', 'PURCHASE', false, G, 'LOW'],
  'vendor.vendor.update': ['Edit suppliers', 'PURCHASE', false, G, 'MEDIUM', ['vendor.vendor.read']],
  'vendor.vendor.deactivate': ['Deactivate suppliers', 'PURCHASE', false, G, 'HIGH', ['vendor.vendor.read']],

  'workforce.employee.create': ['Add employees (Employee scope)', 'WORKFORCE', true, 'SYSTEM_ONLY', 'HIGH'],
  'workforce.employee.read': ['View employees', 'WORKFORCE', true, G, 'LOW'],
  'workforce.employee.update': ['Edit employees', 'WORKFORCE', true, G, 'MEDIUM', ['workforce.employee.read']],
  'workforce.employee.account': ['Manage employee logins (Employee scope)', 'WORKFORCE', true, 'SYSTEM_ONLY', 'HIGH'],
  'workforce.attendance.punch_self': ['Punch own attendance', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],
  'workforce.attendance.read': ['View attendance', 'WORKFORCE', true, 'SELF_FALLBACK', 'LOW'],
  'workforce.attendance.edit': ['Correct attendance', 'WORKFORCE', true, G, 'HIGH', ['workforce.attendance.read']],
  'workforce.attendance.verify': ['Verify attendance', 'WORKFORCE', true, G, 'MEDIUM', ['workforce.attendance.read']],
  'workforce.break.log_self': ['Log own breaks', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],
  'workforce.shift.create': ['Create shifts', 'WORKFORCE', true, G, 'MEDIUM', ['workforce.shift.read']],
  'workforce.shift.read': ['View shifts', 'WORKFORCE', true, 'SELF_FALLBACK', 'LOW'],
  'workforce.leave.request': ['Request own leave', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],
  'workforce.leave.read': ['View leave', 'WORKFORCE', true, 'SELF_FALLBACK', 'LOW'],
  'workforce.leave.decide': ['Approve or reject leave', 'WORKFORCE', true, G, 'HIGH', ['workforce.leave.read']],
  'workforce.salary.read': ['View salaries', 'WORKFORCE', true, G, 'HIGH'],
  'workforce.salary.write': ['Edit salaries', 'WORKFORCE', true, G, 'HIGH', ['workforce.salary.read']],
  'workforce.performance.read': ['View staff performance', 'WORKFORCE', true, G, 'MEDIUM'],

  'task.task.create': ['Create tasks', 'TASKS', true, G, 'MEDIUM', ['task.task.read']],
  'task.task.read': ['View tasks', 'TASKS', true, 'SELF_FALLBACK', 'LOW'],
  'task.task.update_self': ['Update own tasks', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],
  'task.task.complete': ['Complete own tasks', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],
  'task.task.verify': ['Verify tasks', 'TASKS', true, G, 'MEDIUM', ['task.task.read']],
  'task.task.cancel': ['Cancel tasks', 'TASKS', true, G, 'HIGH', ['task.task.read']],
  'task.template.manage': ['Manage checklist templates', 'TASKS', false, G, 'MEDIUM'],
  'task.recurrence.manage': ['Manage recurring tasks', 'TASKS', false, G, 'MEDIUM'],
  'task.comment.create': ['Comment on tasks', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],

  'sales.entry.create': ['Enter daily sales', 'SALES', true, G, 'MEDIUM', ['sales.entry.read']],
  'sales.entry.read': ['View daily sales', 'SALES', true, G, 'LOW'],
  'sales.entry.amend': ['Amend daily sales', 'SALES', true, G, 'HIGH', ['sales.entry.read']],
  'sales.entry.unlock': ['Unlock a locked sales day', 'SALES', true, G, 'HIGH', ['sales.entry.read']],

  'analytics.dashboard.read': ['View the home dashboard', 'REPORTS', true, G, 'LOW'],
  'analytics.sales.read': ['Sales reports', 'REPORTS', true, G, 'MEDIUM'],
  'analytics.consumption.read': ['Consumption reports', 'REPORTS', true, G, 'LOW'],
  'analytics.performance.read': ['Performance reports', 'REPORTS', true, G, 'MEDIUM'],
  'analytics.waste.read': ['Wastage reports', 'REPORTS', true, G, 'LOW'],
  'analytics.pnl.read': ['Profit and loss report', 'REPORTS', true, G, 'HIGH'],
  'analytics.export.create': ['Export reports', 'REPORTS', true, G, 'HIGH'],

  'messaging.direct.send': ['Send direct messages', 'MESSAGING', false, G, 'LOW'],
  'messaging.broadcast.send': ['Send broadcasts', 'MESSAGING', true, G, 'HIGH', ['messaging.message.read']],
  'messaging.message.read': ['Read messages', 'MESSAGING', true, G, 'LOW'],
  'notification.own.read': ['Own notifications', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],
  'notification.preference.update': ['Own notification settings', 'ACCOUNT', false, 'IMPLICIT', 'LOW'],

  'crm.customer.read': ['View customers', 'CRM', true, G, 'MEDIUM'],
  'crm.game.configure': ['Configure the game', 'CRM', false, G, 'MEDIUM'],
  'crm.game.publish': ['Publish the game', 'CRM', false, G, 'HIGH', ['crm.game.configure']],
  'crm.reward.define': ['Define rewards', 'CRM', false, G, 'MEDIUM'],
  'crm.reward.issue': ['Issue rewards', 'CRM', false, G, 'HIGH', ['crm.reward.define']],
  'crm.reward.redeem': ['Redeem rewards at the counter', 'CRM', true, G, 'MEDIUM', ['crm.customer.read']],
  'crm.analytics.read': ['Customer reports', 'CRM', true, G, 'MEDIUM'],
};

export const PERMISSION_CATALOGUE: readonly PermissionInfo[] = PERMISSION_KEYS.map((key) => {
  const [label, module, outletScoped, holder, sensitivity, requires = []] = ROWS[key];
  return { key, module, outletScoped, holder, sensitivity, label, requires };
});

export const PERMISSION_INFO: Readonly<Record<PermissionKey, PermissionInfo>> = Object.fromEntries(
  PERMISSION_CATALOGUE.map((p) => [p.key, p]),
) as Record<PermissionKey, PermissionInfo>;

export function isPermissionKey(value: string): value is PermissionKey {
  return Object.hasOwn(PERMISSION_INFO, value);
}

/** Keys a position or a user override may carry. */
export function isGrantable(key: string): boolean {
  return isPermissionKey(key) && ['GRANTABLE', 'SELF_FALLBACK'].includes(PERMISSION_INFO[key].holder);
}

// ---- request schemas -------------------------------------------------------

const permissionKeySchema = z.string().refine(isGrantable, 'Unknown or not assignable permission');

// Same rule as the existing usernameSchema in admin.ts, minus the BMEMP check,
// which lives there and is applied by the API on create.
export const dashboardUsernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'At least 3 characters')
  .max(40, 'At most 40 characters')
  .regex(/^[a-z0-9._-]+$/, 'Letters, digits, dot, dash and underscore only');

/** Single-use, so common words are allowed (P-10: at least 8 characters). */
export const temporaryPasswordSchema = z.string().min(8, 'At least 8 characters').max(128);

export const outletAccessSchema = z
  .object({
    module: z.enum(ACCESS_MODULES),
    allOutlets: z.boolean(),
    outletIds: z.array(uuidSchema).max(50).default([]),
  })
  .strict();
export type OutletAccessInput = z.infer<typeof outletAccessSchema>;

export const accessConfigSchema = z
  .object({
    positionIds: z.array(uuidSchema).max(20).default([]),
    overrides: z.record(permissionKeySchema, z.enum(['GRANT', 'DENY'])).default({}),
    outletAccess: z.array(outletAccessSchema).max(ACCESS_MODULES.length).default([]),
  })
  .strict()
  .refine((c) => new Set(c.outletAccess.map((o) => o.module)).size === c.outletAccess.length, {
    path: ['outletAccess'],
    message: 'Each module may appear once',
  });
export type AccessConfigInput = z.infer<typeof accessConfigSchema>;

export const createDashboardUserSchema = z
  .object({
    username: dashboardUsernameSchema,
    temporaryPassword: temporaryPasswordSchema,
    access: accessConfigSchema,
  })
  .strict();
export type CreateDashboardUserDto = z.infer<typeof createDashboardUserSchema>;

export const updateUserAccessSchema = z
  .object({ access: accessConfigSchema, version: z.number().int().min(0) })
  .strict();
export type UpdateUserAccessDto = z.infer<typeof updateUserAccessSchema>;

export const positionSchema = z
  .object({
    name: z.string().trim().min(2, 'At least 2 characters').max(60),
    description: z.string().trim().max(280).nullish(),
  })
  .strict();
export type PositionDto = z.infer<typeof positionSchema>;

export const updatePositionSchema = positionSchema.extend({ version: z.number().int().min(0) }).strict();
export type UpdatePositionDto = z.infer<typeof updatePositionSchema>;

export const positionPermissionsSchema = z
  .object({ keys: z.array(permissionKeySchema).max(PERMISSION_KEYS.length), version: z.number().int().min(0) })
  .strict();
export type PositionPermissionsDto = z.infer<typeof positionPermissionsSchema>;
