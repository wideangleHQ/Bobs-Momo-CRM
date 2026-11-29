import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERROR_CODES, type PermissionKey } from '@bobs-momo/shared';
import { DomainError } from '../errors/domain.error';
import { IS_PUBLIC_KEY, PERMISSIONS_KEY } from '../decorators/permissions.decorator';
import type { AuthedRequest } from '../types/request';

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()])) {
      return true;
    }

    const required = this.reflector.getAllAndOverride<PermissionKey[]>(PERMISSIONS_KEY, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    if (!required?.length) return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const user = req.user;
    if (!user) {
      throw new DomainError(HttpStatus.UNAUTHORIZED, ERROR_CODES.AUTH_TOKEN_MISSING, 'Sign in to continue');
    }

    // Resolved by AccessService in JwtAuthGuard: positions, overrides and
    // module outlet access, or the system role. Never anything the client sent.
    const grants = user.grants;
    const key = required.find((k) => Object.hasOwn(grants, k));
    if (!key) {
      throw new DomainError(HttpStatus.FORBIDDEN, ERROR_CODES.COMMON_FORBIDDEN, 'Not allowed');
    }

    const g = grants[key]!;
    req.grant = { key, modifier: g.modifier, allOutlets: g.allOutlets, outletIds: g.outletIds };
    return true;
  }
}
