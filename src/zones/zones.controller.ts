import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { Role } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { CheckDto, PickupPointDto, WarehouseDto, ZoneDto } from './zones.dto';
import { ZonesService } from './zones.service';

@Controller('zones')
export class ZonesController {
  constructor(private zones: ZonesService, private audit: AuditService) {}

  /** Customer map: active zones + pickup points */
  @Public()
  @Get('map')
  map() {
    return this.zones.publicMap();
  }

  /** Can we deliver here? Which methods / pickup points are available? */
  @Public()
  @Get('check')
  check(@Query() q: CheckDto) {
    return this.zones.check(q.lat, q.lng);
  }

  // ----- admin -----
  @Roles(Role.DISTRICT_MANAGER, Role.WAREHOUSE_MANAGER)
  @Get()
  list() {
    return this.zones.listZones();
  }

  @Roles(Role.SUPER_ADMIN)
  @Post()
  async create(@Body() dto: ZoneDto, @CurrentUser() u: AuthUser) {
    const z = await this.zones.saveZone(dto);
    await this.audit.log(u.id, 'CREATE', 'Zone', z.id, { name: z.name });
    return z;
  }

  @Roles(Role.SUPER_ADMIN)
  @Put(':id')
  async update(@Param('id') id: string, @Body() dto: ZoneDto, @CurrentUser() u: AuthUser) {
    const z = await this.zones.saveZone(dto, id);
    await this.audit.log(u.id, 'UPDATE', 'Zone', id, { name: z.name, isActive: z.isActive });
    return z;
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete(':id')
  async remove(@Param('id') id: string, @CurrentUser() u: AuthUser) {
    const r = await this.zones.deleteZone(id);
    await this.audit.log(u.id, 'DELETE', 'Zone', id);
    return r;
  }

  @Roles(Role.DISTRICT_MANAGER, Role.WAREHOUSE_MANAGER)
  @Get('points')
  points() {
    return this.zones.listPoints();
  }

  @Roles(Role.SUPER_ADMIN)
  @Post('points')
  async createPoint(@Body() dto: PickupPointDto, @CurrentUser() u: AuthUser) {
    const p = await this.zones.savePoint(dto);
    await this.audit.log(u.id, 'CREATE', 'PickupPoint', p.id, { name: p.name, type: p.type });
    return p;
  }

  @Roles(Role.SUPER_ADMIN)
  @Put('points/:id')
  async updatePoint(@Param('id') id: string, @Body() dto: PickupPointDto, @CurrentUser() u: AuthUser) {
    const p = await this.zones.savePoint(dto, id);
    await this.audit.log(u.id, 'UPDATE', 'PickupPoint', id, { name: p.name });
    return p;
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete('points/:id')
  async removePoint(@Param('id') id: string, @CurrentUser() u: AuthUser) {
    const r = await this.zones.deletePoint(id);
    await this.audit.log(u.id, 'DELETE', 'PickupPoint', id);
    return r;
  }
}

@Controller('warehouses')
export class WarehousesController {
  constructor(private zones: ZonesService, private audit: AuditService) {}

  @Roles(Role.WAREHOUSE_MANAGER, Role.DISTRICT_MANAGER, Role.ACCOUNTS_MANAGER)
  @Get()
  list() {
    return this.zones.listWarehouses();
  }

  @Roles(Role.SUPER_ADMIN)
  @Post()
  async create(@CurrentUser() u: AuthUser, @Body() dto: WarehouseDto) {
    const w = await this.zones.saveWarehouse(dto);
    await this.audit.log(u.id, 'CREATE', 'Warehouse', w.id, { name: w.name, code: w.code });
    return w;
  }

  @Roles(Role.SUPER_ADMIN)
  @Put(':id')
  async update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() dto: WarehouseDto) {
    const w = await this.zones.saveWarehouse(dto, id);
    await this.audit.log(u.id, 'UPDATE', 'Warehouse', id, { name: w.name, code: w.code });
    return w;
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete(':id')
  async remove(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    const r = await this.zones.deleteWarehouse(id);
    await this.audit.log(u.id, 'DELETE', 'Warehouse', id);
    return r;
  }
}
