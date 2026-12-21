import { BadRequestException, Body, Controller, ForbiddenException, Get, NotFoundException, Param, Patch, Post } from '@nestjs/common';
import { GroupOrderStatus, OrderStatus, Role } from '@prisma/client';
import { IsDateString, IsEnum, IsOptional, IsString, Length } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { randomCode, round2, toNum } from '../common/utils';
import { PrismaService } from '../prisma/prisma.service';

class CreateGroupDto {
  @IsString() @Length(3, 80) name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() villageId?: string;
  @IsDateString() closesAt!: string;
  @IsOptional() @IsDateString() deliveryDate?: string;
}
class UpdateGroupDto {
  @IsOptional() @IsEnum(GroupOrderStatus) status?: GroupOrderStatus;
  @IsOptional() @IsDateString() closesAt?: string;
  @IsOptional() @IsDateString() deliveryDate?: string;
}
class JoinDto {
  @IsOptional() @IsString() familyName?: string;
}

const COORDINATORS = [Role.VILLAGE_COORDINATOR, Role.MANDAL_COORDINATOR, Role.DISTRICT_MANAGER, Role.SALES_ASSOCIATE];

@Controller('groups')
export class GroupsController {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  /** Open groups anyone can join + groups I belong to / coordinate */
  @Get()
  async list(@CurrentUser() u: AuthUser) {
    const isAdmin = u.role === Role.SUPER_ADMIN;
    return this.prisma.groupOrder.findMany({
      where: isAdmin
        ? {}
        : { OR: [{ status: GroupOrderStatus.OPEN }, { coordinatorId: u.id }, { members: { some: { userId: u.id } } }] },
      include: {
        village: true,
        coordinator: { select: { name: true, phone: true } },
        _count: { select: { members: true, orders: true } },
        members: { where: { userId: u.id }, select: { id: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  @Get('code/:code')
  async byCode(@Param('code') code: string) {
    const g = await this.prisma.groupOrder.findUnique({ where: { code: code.toUpperCase() }, select: { id: true } });
    if (!g) throw new NotFoundException('Group code not found');
    return g;
  }

  /** Group detail with combined bulk list + savings */
  @Get(':id')
  async get(@Param('id') id: string, @CurrentUser() u: AuthUser) {
    const g = await this.prisma.groupOrder.findUnique({
      where: { id },
      include: {
        village: { include: { mandal: true } },
        coordinator: { select: { id: true, name: true, phone: true } },
        members: { include: { user: { select: { id: true, name: true, phone: true } } } },
        orders: {
          where: { status: { not: OrderStatus.CANCELLED } },
          include: { items: { include: { product: { select: { price: true } } } } },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!g) throw new NotFoundException('Group not found');
    const isManager = u.role === Role.SUPER_ADMIN || g.coordinatorId === u.id;

    // Combined bulk purchase list
    const bulk = new Map<string, { productId: string; name: string; unit: string; qty: number; amount: number; retail: number }>();
    for (const o of g.orders)
      for (const i of o.items) {
        const cur = bulk.get(i.productId) ?? { productId: i.productId, name: i.name, unit: i.unit, qty: 0, amount: 0, retail: 0 };
        cur.qty += i.qty;
        cur.amount = round2(cur.amount + toNum(i.total));
        cur.retail = round2(cur.retail + toNum(i.product.price) * i.qty);
        bulk.set(i.productId, cur);
      }
    const bulkList = [...bulk.values()].sort((a, b) => a.name.localeCompare(b.name));
    const totalAmount = round2(bulkList.reduce((s, b) => s + b.amount, 0));
    const retailAmount = round2(bulkList.reduce((s, b) => s + b.retail, 0));

    const visibleOrders = isManager ? g.orders : g.orders.filter((o) => o.userId === u.id);
    return {
      ...g,
      orders: visibleOrders.map((o) => ({
        id: o.id, orderNo: o.orderNo, userId: o.userId, customerName: o.customerName, total: o.total, status: o.status,
        paymentStatus: o.paymentStatus, paymentMethod: o.paymentMethod, items: o.items.map(({ product, ...rest }) => rest),
      })),
      isManager,
      isMember: g.members.some((m) => m.userId === u.id),
      bulkList: isManager ? bulkList : undefined,
      summary: { families: g.members.length, orders: g.orders.length, totalAmount, retailAmount, savings: round2(retailAmount - totalAmount) },
    };
  }

  @Roles(...COORDINATORS)
  @Post()
  async create(@Body() dto: CreateGroupDto, @CurrentUser() u: AuthUser) {
    if (new Date(dto.closesAt) <= new Date()) throw new BadRequestException('Closing date must be in the future');
    const g = await this.prisma.groupOrder.create({
      data: {
        name: dto.name,
        description: dto.description,
        villageId: dto.villageId || null,
        closesAt: new Date(dto.closesAt),
        deliveryDate: dto.deliveryDate ? new Date(dto.deliveryDate) : null,
        coordinatorId: u.id,
        code: `G${randomCode(5)}`,
      },
    });
    await this.audit.log(u.id, 'CREATE', 'GroupOrder', g.id, dto);
    return g;
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: UpdateGroupDto, @CurrentUser() u: AuthUser) {
    const g = await this.prisma.groupOrder.findUniqueOrThrow({ where: { id } });
    if (u.role !== Role.SUPER_ADMIN && g.coordinatorId !== u.id) throw new ForbiddenException();
    const res = await this.prisma.groupOrder.update({
      where: { id },
      data: {
        status: dto.status,
        closesAt: dto.closesAt ? new Date(dto.closesAt) : undefined,
        deliveryDate: dto.deliveryDate ? new Date(dto.deliveryDate) : undefined,
      },
    });
    await this.audit.log(u.id, 'UPDATE', 'GroupOrder', id, dto);
    return res;
  }

  @Post(':id/join')
  async join(@Param('id') id: string, @Body() dto: JoinDto, @CurrentUser() u: AuthUser) {
    const g = await this.prisma.groupOrder.findUniqueOrThrow({ where: { id } });
    if (g.status !== GroupOrderStatus.OPEN || g.closesAt < new Date()) throw new BadRequestException('This group is closed');
    return this.prisma.groupMember.upsert({
      where: { groupOrderId_userId: { groupOrderId: id, userId: u.id } },
      create: { groupOrderId: id, userId: u.id, familyName: dto.familyName },
      update: { familyName: dto.familyName },
    });
  }
}
