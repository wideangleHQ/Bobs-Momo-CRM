import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  createCategorySchema,
  createDepartmentSchema,
  createOutletSchema,
  createUnitSchema,
  listAuditQuery,
  listDepartmentsQuery,
  updateCategorySchema,
  updateDepartmentSchema,
  updateOutletSchema,
  updateUnitSchema,
  type CreateCategoryDto,
  type CreateDepartmentDto,
  type CreateOutletDto,
  type CreateUnitDto,
  type ListAuditQuery,
  type ListDepartmentsQuery,
  type UpdateCategoryDto,
  type UpdateDepartmentDto,
  type UpdateOutletDto,
  type UpdateUnitDto,
} from '@bobs-momo/shared';
import { Scope } from '../../common/decorators/current-user.decorator';
import { Permissions } from '../../common/decorators/permissions.decorator';
import { pageQuerySchema, type PageQuery } from '@bobs-momo/shared';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { AuthedRequest, RequestScope } from '../../common/types/request';
import { actorOf } from './audit-writer';
import { AdminAuditService } from './audit.service';
import { AdminOutletsService } from './outlets.service';
import { AdminReferenceService } from './reference.service';

@Controller('admin')
export class AdminController {
  constructor(
    private readonly outlets: AdminOutletsService,
    private readonly reference: AdminReferenceService,
    private readonly audit: AdminAuditService,
  ) {}

  // ---- outlets and departments -------------------------------------------

  @Get('outlets')
  @Permissions('admin.outlet.manage')
  listOutlets() {
    return this.outlets.listOutlets();
  }

  @Post('outlets')
  @Permissions('admin.outlet.manage')
  @HttpCode(HttpStatus.CREATED)
  createOutlet(
    @Body(new ZodValidationPipe(createOutletSchema)) dto: CreateOutletDto,
    @Req() req: AuthedRequest,
  ) {
    return this.outlets.createOutlet(dto, actorOf(req));
  }

  @Patch('outlets/:id')
  @Permissions('admin.outlet.manage')
  updateOutlet(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateOutletSchema)) dto: UpdateOutletDto,
    @Req() req: AuthedRequest,
  ) {
    return this.outlets.updateOutlet(id, dto, actorOf(req));
  }

  @Get('departments')
  @Permissions('admin.department.manage')
  listDepartments(
    @Query(new ZodValidationPipe(listDepartmentsQuery)) query: ListDepartmentsQuery,
    @Scope() scope: RequestScope,
  ) {
    return this.outlets.listDepartments(query, scope);
  }

  @Post('departments')
  @Permissions('admin.department.manage')
  @HttpCode(HttpStatus.CREATED)
  createDepartment(
    @Body(new ZodValidationPipe(createDepartmentSchema)) dto: CreateDepartmentDto,
    @Req() req: AuthedRequest,
    @Scope() scope: RequestScope,
  ) {
    return this.outlets.createDepartment(dto, actorOf(req), scope);
  }

  @Patch('departments/:id')
  @Permissions('admin.department.manage')
  updateDepartment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateDepartmentSchema)) dto: UpdateDepartmentDto,
    @Req() req: AuthedRequest,
    @Scope() scope: RequestScope,
  ) {
    return this.outlets.updateDepartment(id, dto, actorOf(req), scope);
  }

  // ---- reference data ----------------------------------------------------

  @Get('categories')
  @Permissions('inventory.category.manage')
  listCategories() {
    return this.reference.listCategories();
  }

  @Post('categories')
  @Permissions('inventory.category.manage')
  @HttpCode(HttpStatus.CREATED)
  createCategory(
    @Body(new ZodValidationPipe(createCategorySchema)) dto: CreateCategoryDto,
    @Req() req: AuthedRequest,
  ) {
    return this.reference.createCategory(dto, actorOf(req));
  }

  @Patch('categories/:id')
  @Permissions('inventory.category.manage')
  updateCategory(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateCategorySchema)) dto: UpdateCategoryDto,
    @Req() req: AuthedRequest,
  ) {
    return this.reference.updateCategory(id, dto, actorOf(req));
  }

  @Get('units')
  @Permissions('inventory.unit.manage')
  listUnits() {
    return this.reference.listUnits();
  }

  @Post('units')
  @Permissions('inventory.unit.manage')
  @HttpCode(HttpStatus.CREATED)
  createUnit(
    @Body(new ZodValidationPipe(createUnitSchema)) dto: CreateUnitDto,
    @Req() req: AuthedRequest,
  ) {
    return this.reference.createUnit(dto, actorOf(req));
  }

  @Patch('units/:id')
  @Permissions('inventory.unit.manage')
  updateUnit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(updateUnitSchema)) dto: UpdateUnitDto,
    @Req() req: AuthedRequest,
  ) {
    return this.reference.updateUnit(id, dto, actorOf(req));
  }

  // ---- audit log ---------------------------------------------------------

  // The only audit route in the application. There is no POST, PATCH or DELETE
  // here and there must never be one: an admin action with no trail is exactly
  // what this module exists to prevent.
  @Get('audit-log')
  @Permissions('admin.audit.read')
  listAuditLog(
    @Query(new ZodValidationPipe(listAuditQuery)) query: ListAuditQuery,
    @Scope() scope: RequestScope,
  ) {
    return this.audit.list(query, scope);
  }

  // Behind the audit key rather than a new one: it is the same question, which
  // is "what did the system do, and what did it fail to do".
  @Get('outbox/dead')
  @Permissions('admin.audit.read')
  listDeadLetters(@Query(new ZodValidationPipe(pageQuerySchema)) query: PageQuery) {
    return this.audit.deadLetters(query);
  }
}
