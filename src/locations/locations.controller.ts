import { Body, Controller, Delete, Get, Param, Post, Query } from '@nestjs/common';
import { Role } from '@prisma/client';
import { IsOptional, IsString, Length, Matches } from 'class-validator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';

class LocationDto {
  @IsString() @Length(2, 80) name!: string;
  @IsOptional() @IsString() nameTe?: string;
  @IsOptional() @IsString() parentId?: string; // districtId for mandal, mandalId for village
  @IsOptional() @Matches(/^\d{6}$/) pincode?: string;
}

@Controller('locations')
export class LocationsController {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  /** Full tree: districts → mandals → villages */
  @Public()
  @Get()
  tree() {
    return this.prisma.district.findMany({
      orderBy: { name: 'asc' },
      include: { mandals: { orderBy: { name: 'asc' }, include: { villages: { orderBy: { name: 'asc' } } } } },
    });
  }

  @Public()
  @Get('villages')
  villages(@Query('q') q?: string) {
    return this.prisma.village.findMany({
      where: q ? { name: { contains: q, mode: 'insensitive' } } : undefined,
      include: { mandal: { include: { district: true } } },
      orderBy: { name: 'asc' },
      take: 100,
    });
  }

  @Roles(Role.SUPER_ADMIN)
  @Post('districts')
  async addDistrict(@Body() dto: LocationDto, @CurrentUser() u: AuthUser) {
    const d = await this.prisma.district.create({ data: { name: dto.name, nameTe: dto.nameTe } });
    await this.audit.log(u.id, 'CREATE', 'District', d.id, dto);
    return d;
  }

  @Roles(Role.SUPER_ADMIN)
  @Post('mandals')
  async addMandal(@Body() dto: LocationDto, @CurrentUser() u: AuthUser) {
    const m = await this.prisma.mandal.create({ data: { name: dto.name, nameTe: dto.nameTe, districtId: dto.parentId! } });
    await this.audit.log(u.id, 'CREATE', 'Mandal', m.id, dto);
    return m;
  }

  @Roles(Role.SUPER_ADMIN)
  @Post('villages')
  async addVillage(@Body() dto: LocationDto, @CurrentUser() u: AuthUser) {
    const v = await this.prisma.village.create({
      data: { name: dto.name, nameTe: dto.nameTe, mandalId: dto.parentId!, pincode: dto.pincode },
    });
    await this.audit.log(u.id, 'CREATE', 'Village', v.id, dto);
    return v;
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete(':kind/:id')
  async remove(@Param('kind') kind: string, @Param('id') id: string, @CurrentUser() u: AuthUser) {
    if (kind === 'districts') await this.prisma.district.delete({ where: { id } });
    else if (kind === 'mandals') await this.prisma.mandal.delete({ where: { id } });
    else if (kind === 'villages') await this.prisma.village.delete({ where: { id } });
    await this.audit.log(u.id, 'DELETE', kind, id);
    return { ok: true };
  }
}
