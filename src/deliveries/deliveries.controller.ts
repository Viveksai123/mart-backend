import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { DeliveryStatus, OrderStatus, PaymentMethod, PaymentStatus, Prisma, Role } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsBoolean, IsDateString, IsEnum, IsNumber, IsOptional, IsString, Min } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { OrdersService } from '../orders/orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { ci, pageArgs, paged } from '../common/paging';

class AssignDto {
  @IsString() partnerId!: string;
  @IsOptional() @IsDateString() scheduledAt?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) fee?: number;
  @IsOptional() @IsString() notes?: string;
}
class DeliveryUpdateDto {
  @IsEnum(DeliveryStatus) status!: DeliveryStatus;
  /** Partner: "I handed it over" – the admin then confirms DELIVERED */
  @IsOptional() @IsBoolean() reportDelivered?: boolean;
  @IsOptional() @IsString() notes?: string;
}

@Controller('deliveries')
export class DeliveriesController {
  constructor(private prisma: PrismaService, private orders: OrdersService, private audit: AuditService) {}

  /** Delivery partners with their zones; ?orderId= returns only those who cover that order's zone */
  @Roles(Role.WAREHOUSE_MANAGER)
  @Get('partners')
  async partners(@Query('orderId') orderId?: string) {
    let zoneId: string | null = null;
    if (orderId) zoneId = (await this.prisma.order.findUnique({ where: { id: orderId }, select: { zoneId: true } }))?.zoneId ?? null;
    return this.prisma.user.findMany({
      where: { role: Role.DELIVERY_PARTNER, isActive: true, ...(zoneId ? { deliveryZones: { some: { id: zoneId } } } : {}) },
      select: { id: true, name: true, phone: true, deliveryZones: { select: { id: true, name: true } } },
      orderBy: { name: 'asc' },
    });
  }

  @Roles(Role.WAREHOUSE_MANAGER)
  @Get()
  async all(
    @CurrentUser() u: AuthUser, @Query('status') status?: DeliveryStatus, @Query('q') q?: string,
    @Query('page') page?: string, @Query('pageSize') pageSize?: string,
  ) {
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { warehouseId: true } });
    const where: Prisma.DeliveryWhereInput = {
      ...(u.role === Role.WAREHOUSE_MANAGER && me.warehouseId ? { order: { warehouseId: me.warehouseId } } : {}),
      status: status || undefined,
      ...(q ? { OR: [{ order: { orderNo: ci(q) } }, { order: { customerName: ci(q) } }, { order: { phone: ci(q) } }, { partner: { name: ci(q) } }] } : {}),
    };
    return paged(pageArgs(page, pageSize), () => this.prisma.delivery.count({ where }), (w) => this.prisma.delivery.findMany({
      where,
      ...w,
      orderBy: { createdAt: 'desc' },
      include: {
        partner: { select: { name: true, phone: true } },
        order: { select: { orderNo: true, customerName: true, addressLine: true, status: true, total: true, latitude: true, longitude: true, zone: { select: { name: true } }, warehouse: { select: { code: true } } } },
      },
    }), 300);
  }

  @Roles(Role.DELIVERY_PARTNER)
  @Get('mine')
  mine(@CurrentUser() u: AuthUser) {
    return this.prisma.delivery.findMany({
      where: { partnerId: u.id },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      include: { order: { include: { items: true, village: true } } },
    });
  }

  /** Assign a delivery partner → order goes OUT_FOR_DELIVERY */
  @Roles(Role.WAREHOUSE_MANAGER)
  @Post('order/:orderId/assign')
  async assign(@Param('orderId') orderId: string, @Body() dto: AssignDto, @CurrentUser() u: AuthUser) {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    if (!([OrderStatus.CONFIRMED, OrderStatus.PACKED, OrderStatus.OUT_FOR_DELIVERY] as OrderStatus[]).includes(order.status))
      throw new BadRequestException('Only confirmed or packed orders can be dispatched');
    if (order.paymentMethod === PaymentMethod.UPI && order.paymentStatus !== PaymentStatus.PAID)
      throw new BadRequestException('Verify the UPI payment before dispatching');
    // A warehouse manager can only dispatch their own warehouse's orders
    if (u.role === Role.WAREHOUSE_MANAGER) {
      const me = await this.prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { warehouseId: true } });
      if (me.warehouseId && order.warehouseId !== me.warehouseId) throw new ForbiddenException('This order belongs to another warehouse');
    }
    const partner = await this.prisma.user.findFirst({
      where: { id: dto.partnerId, role: Role.DELIVERY_PARTNER, isActive: true },
      include: { deliveryZones: { select: { id: true } } },
    });
    if (!partner) throw new BadRequestException('Select a valid delivery partner');
    // Delivery partners deliver only in the zones they are linked to
    if (order.zoneId && !partner.deliveryZones.some((z) => z.id === order.zoneId))
      throw new BadRequestException(`${partner.name} is not linked to this order's delivery zone. Link them in Members or pick another partner.`);
    const data = {
      partnerId: dto.partnerId,
      scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : undefined,
      fee: dto.fee,
      notes: dto.notes,
      status: DeliveryStatus.ASSIGNED,
    };
    const d = await this.prisma.$transaction(async (tx) => {
      const del = await tx.delivery.upsert({ where: { orderId }, create: { orderId, ...data }, update: data });
      await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.OUT_FOR_DELIVERY } });
      return del;
    });
    await this.audit.log(u.id, 'ASSIGN', 'Delivery', d.id, dto);
    return d;
  }

  /**
   * Partner: Picked up / Could not deliver / report handed over.
   * Only the admin confirms DELIVERED – that records COD cash and releases commissions + credits.
   */
  @Roles(Role.DELIVERY_PARTNER, Role.WAREHOUSE_MANAGER)
  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: DeliveryUpdateDto, @CurrentUser() u: AuthUser) {
    const d = await this.prisma.delivery.findUniqueOrThrow({ where: { id } });
    if (u.role === Role.DELIVERY_PARTNER && d.partnerId !== u.id) throw new ForbiddenException();
    if (d.status === DeliveryStatus.DELIVERED) throw new BadRequestException('Already delivered');
    if (dto.status === DeliveryStatus.DELIVERED && u.role !== Role.SUPER_ADMIN)
      throw new ForbiddenException('Only the admin can mark an order as delivered. Use “Handed over” to report it.');
    if (dto.reportDelivered) {
      await this.prisma.delivery.update({ where: { id }, data: { reportedAt: new Date(), status: DeliveryStatus.PICKED, notes: dto.notes ?? d.notes } });
      await this.audit.log(u.id, 'DELIVERY_REPORTED', 'Delivery', id, dto);
      return this.prisma.delivery.findUnique({ where: { id }, include: { order: true } });
    }
    await this.prisma.$transaction(async (tx) => {
      if (dto.status === DeliveryStatus.DELIVERED) {
        await tx.delivery.update({ where: { id }, data: { notes: dto.notes ?? d.notes } });
        await this.orders.markDelivered(tx, d.orderId);
      } else {
        await tx.delivery.update({ where: { id }, data: { status: dto.status, notes: dto.notes ?? d.notes } });
      }
    });
    await this.audit.log(u.id, `DELIVERY_${dto.status}`, 'Delivery', id, dto);
    return this.prisma.delivery.findUnique({ where: { id }, include: { order: true } });
  }
}
