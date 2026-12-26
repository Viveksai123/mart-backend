import { Body, Controller, Get, Post } from '@nestjs/common';
import { Role } from '@prisma/client';
import { ArrayNotEmpty, IsArray, IsIn, IsString } from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { CLEAR_SCOPES, MaintenanceService } from './maintenance.service';

class ClearDto {
  @IsArray() @ArrayNotEmpty() @IsIn(CLEAR_SCOPES as unknown as string[], { each: true }) scopes!: string[];
  @IsString() confirm!: string;
}

/** Super admin only (enforced here AND inside the service) */
@Controller('admin/maintenance')
@Roles(Role.SUPER_ADMIN)
export class MaintenanceController {
  constructor(private svc: MaintenanceService) {}

  @Get('summary')
  summary(@CurrentUser() u: AuthUser) {
    return this.svc.summary(u);
  }

  @Post('clear')
  clear(@CurrentUser() u: AuthUser, @Body() dto: ClearDto) {
    return this.svc.clear(u, dto.scopes, dto.confirm);
  }
}
