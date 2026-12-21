import { Controller, Get, Query } from '@nestjs/common';
import { Role } from '@prisma/client';
import { Roles } from '../common/decorators/roles.decorator';
import { AuditService } from './audit.service';

@Controller('audit-logs')
@Roles(Role.SUPER_ADMIN)
export class AuditController {
  constructor(private audit: AuditService) {}

  @Get()
  list(@Query('entity') entity?: string, @Query('take') take?: string, @Query('skip') skip?: string) {
    return this.audit.list({ entity, take: take ? +take : undefined, skip: skip ? +skip : undefined });
  }
}
