import type { PermissionKey } from '@bobs-momo/shared';
import type { AuthedUser } from './types/request';

export { PERMISSIONS } from '@bobs-momo/shared';

/**
 * Whether the signed-in account holds `key`, as resolved by AccessService for
 * this request. For the few checks that depend on a second permission inside
 * an endpoint (adjustments, unlocking a sales day, deciding leave).
 */
export function holds(user: AuthedUser, key: PermissionKey): boolean {
  return Object.hasOwn(user.grants, key);
}
