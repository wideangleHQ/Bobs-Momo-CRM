import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import {
  ACCESS_MODULES,
  ACCESS_MODULE_LABELS,
  PERMISSION_CATALOGUE,
  accessConfigSchema,
  createDashboardUserSchema,
  disableUserSchema,
  listUsersQuery,
  positionPermissionsSchema,
  positionSchema,
  updatePositionSchema,
  updateUserAccessSchema,
  updateUserSchema,
  type AccessConfigInput,
  type CreateDashboardUserDto,
  type DisableUserDto,
  type ListUsersQuery,
  type PositionDto,
  type PositionPermissionsDto,
  type UpdatePositionDto,
  type UpdateUserAccessDto,
  type UpdateUserDto,
} from '@bobs-momo/shared';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthedRequest } from '../../common/types/request';
import { actorOf } from './audit-writer';
import { PositionsService } from './positions.service';
import { AdminUsersService } from './users.service';

/**
 * User Management and Positions (Amendment 1.3). Every key used here is
 * SYSTEM_ONLY, so only the Owner and the Admin reach these routes.
 */
@Controller('admin')
export class AccessController {
  constructor(
    private readonly users: AdminUsersService,
    private readonly positions: PositionsService,
  ) {}

  // ---- catalogue ----------------------------------------------------------

  @Get('access/catalogue')
  @Permissions('admin.user.read')
  catalogue() {
    return {
      modules: ACCESS_MODULES.map((m) => ({ module: m, label: ACCESS_MODULE_LABELS[m] })),
      moduleLabels: ACCESS_MODULE_LABELS,
      permissions: PERMISSION_CATALOGUE,
    };
  }

  @Post('access/preview')
  @Permissions('admin.user.read')
  @HttpCode(HttpStatus.OK)
  preview(@Body(new ZodValidationPipe(accessConfigSchema)) dto: AccessConfigInput) {
    return this.users.preview(dto);
  }

  // ---- users ----------------------------------------------------------------

  @Get('users')
  @Permissions('admin.user.read')
  listUsers(@Query(new ZodValidationPipe(listUsersQuery)) query: ListUsersQuery) {
    return this.users.list(query);
  }

  @Get('users/:id')
  @Permissions('admin.user.read')
  getUser(@Param('id', ParseUUIDPipe) id: string) {
    return this.users.get(id);
  }

  @Get('users/:id/access')
  @Permissions('admin.user.read')
  userAccess(@Param('id', ParseUUIDPipe) id: string) {
    return this.users.accessOf(id);
  }

  @Post('users')
  @Permissions('admin.user.create')
  @HttpCode(HttpStatus.CREATED)
  createUser(
    @Body(new ZodValidationPipe(createDashboardUserSchema)) dto: CreateDashboardUserDto,
    @Req() req: AuthedRequest,
  ) {
    return this.users.create(dto, actorOf(req));
  }

  @Patch('users/:id')
  @Permissions('admin.user.update')
  updateUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateUserSchema)) dto: UpdateUserDto,
    @Req() req: AuthedRequest,
  ) {
    return this.users.update(id, dto, actorOf(req));
  }

  @Put('users/:id/access')
  @Permissions('admin.user.update')
  setUserAccess(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateUserAccessSchema)) dto: UpdateUserAccessDto,
    @Req() req: AuthedRequest,
  ) {
    return this.users.setAccess(id, dto, actorOf(req));
  }

  @Post('users/:id/disable')
  @Permissions('admin.user.disable')
  @HttpCode(HttpStatus.OK)
  disableUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(disableUserSchema)) dto: DisableUserDto,
    @Req() req: AuthedRequest,
  ) {
    return this.users.disable(id, dto, actorOf(req));
  }

  @Post('users/:id/reactivate')
  @Permissions('admin.user.disable')
  @HttpCode(HttpStatus.OK)
  reactivateUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(disableUserSchema)) dto: DisableUserDto,
    @Req() req: AuthedRequest,
  ) {
    return this.users.reactivate(id, dto, actorOf(req));
  }

  // ---- positions ------------------------------------------------------------

  @Get('positions')
  @Permissions('admin.user.read')
  listPositions() {
    return this.positions.list();
  }

  @Get('positions/:id')
  @Permissions('admin.user.read')
  getPosition(@Param('id', ParseUUIDPipe) id: string) {
    return this.positions.get(id);
  }

  @Post('positions')
  @Permissions('admin.user.assign_role')
  @HttpCode(HttpStatus.CREATED)
  createPosition(@Body(new ZodValidationPipe(positionSchema)) dto: PositionDto, @Req() req: AuthedRequest) {
    return this.positions.create(dto, actorOf(req));
  }

  @Patch('positions/:id')
  @Permissions('admin.user.assign_role')
  updatePosition(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updatePositionSchema)) dto: UpdatePositionDto,
    @Req() req: AuthedRequest,
  ) {
    return this.positions.update(id, dto, actorOf(req));
  }

  @Put('positions/:id/permissions')
  @Permissions('admin.user.assign_role')
  setPositionPermissions(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(positionPermissionsSchema)) dto: PositionPermissionsDto,
    @Req() req: AuthedRequest,
  ) {
    return this.positions.setPermissions(id, dto, actorOf(req));
  }

  @Post('positions/:id/archive')
  @Permissions('admin.user.assign_role')
  @HttpCode(HttpStatus.OK)
  archivePosition(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthedRequest) {
    return this.positions.setStatus(id, 'ARCHIVED', actorOf(req));
  }

  @Post('positions/:id/reactivate')
  @Permissions('admin.user.assign_role')
  @HttpCode(HttpStatus.OK)
  reactivatePosition(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthedRequest) {
    return this.positions.setStatus(id, 'ACTIVE', actorOf(req));
  }

  @Delete('positions/:id')
  @Permissions('admin.user.assign_role')
  deletePosition(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthedRequest) {
    return this.positions.remove(id, actorOf(req));
  }
}
