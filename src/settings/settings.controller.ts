import { Body, Controller, Get, Put } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from './settings.service';

@Controller('settings')
export class SettingsController {
  constructor(private settings: SettingsService, private audit: AuditService) {}

  @Public()
  @Get('public')
  getPublic() {
    return this.settings.getPublic();
  }

  @Roles(Role.SUPER_ADMIN)
  @Put()
  async update(@Body() body: Record<string, string>, @CurrentUser() user: AuthUser) {
    const res = await this.settings.update(body);
    await this.audit.log(user.id, 'UPDATE', 'Setting', undefined, {
      ...body,
      ...(body.upi_qr_image !== undefined ? { upi_qr_image: body.upi_qr_image ? '[image uploaded]' : '[removed]' } : {}),
    });
    return res;
  }
}
