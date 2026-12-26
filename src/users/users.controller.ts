import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { AdminUpdateUserDto, RegisterCustomerDto } from './users.dto';
import { UsersService } from './users.service';

@Controller('users')
export class UsersController {
  constructor(private users: UsersService) {}

  @Roles(Role.DISTRICT_MANAGER, Role.MANDAL_COORDINATOR, Role.VILLAGE_COORDINATOR, Role.SALES_ASSOCIATE, Role.ACCOUNTS_MANAGER)
  @Get()
  list(@CurrentUser() user: AuthUser, @Query('q') q?: string, @Query('role') role?: Role, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.users.list(user, q, role, page, pageSize);
  }

  @Roles(Role.SUPER_ADMIN)
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: AdminUpdateUserDto) {
    return this.users.adminUpdate(user, id, dto);
  }

  @Roles(Role.SALES_ASSOCIATE, Role.VILLAGE_COORDINATOR, Role.MANDAL_COORDINATOR, Role.DISTRICT_MANAGER)
  @Post('customers')
  register(@CurrentUser() user: AuthUser, @Body() dto: RegisterCustomerDto) {
    return this.users.registerCustomer(user, dto);
  }

  /** Any logged-in user: who invited me, and the families I invited (no earnings data) */
  @Get('me/community')
  community(@CurrentUser() user: AuthUser) {
    return this.users.community(user.id);
  }

  @Public()
  @Get('referral/:code')
  referral(@Param('code') code: string) {
    return this.users.byReferralCode(code);
  }
}
