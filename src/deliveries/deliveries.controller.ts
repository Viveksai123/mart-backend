import { BadRequestException, Body, Controller, ForbiddenException, Get, Param, Patch, Post } from '@nestjs/common';
import { DeliveryStatus, OrderStatus, PaymentMethod, PaymentStatus, Role } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsNumber, IsOptional, IsString, Min } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { OrdersService } from '../orders/orders.service';
import { PrismaService } from '../prisma/prisma.service';

class AssignDto {
  @IsString() partnerId!: string;
  @IsOptional() @IsDateString() scheduledAt?: string;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) fee?: number;
  @IsOptional() @IsString() notes?: string;
}
class DeliveryUpdateDto {
  @IsEnum(DeliveryStatus) status!: DeliveryStatus;
  @IsOptional() @IsString() notes?: string;
}

@Controller('deliveries')
export class DeliveriesController {
  constructor(private prisma: PrismaService, private orders: OrdersService, private audit: AuditService) {}

  @Roles(Role.WAREHOUSE_MANAGER)
  @Get('partners')
  partners() {
    return this.prisma.user.findMany({ where: { role: Role.DELIVERY_PARTNER, isActive: true }, select: { id: true, name: true, phone: true } });
  }

  @Roles(Role.WAREHOUSE_MANAGER)
  @Get()
  all() {
    return this.prisma.delivery.findMany({
      orderBy: { createdAt: 'desc' },
      take: 300,
      include: { partner: { select: { name: true, phone: true } }, order: { select: { orderNo: true, customerName: true, addressLine: true, status: true, total: true } } },
    });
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
    const partner = await this.prisma.user.findFirst({ where: { id: dto.partnerId, role: Role.DELIVERY_PARTNER, isActive: true } });
    if (!partner) throw new BadRequestException('Select a valid delivery partner');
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

  /** Delivery partner updates status (DELIVERED triggers COD collection + commissions) */
  @Roles(Role.DELIVERY_PARTNER, Role.WAREHOUSE_MANAGER)
  @Patch(':id')
  async update(@Param('id') id: string, @Body() dto: DeliveryUpdateDto, @CurrentUser() u: AuthUser) {
    const d = await this.prisma.delivery.findUniqueOrThrow({ where: { id } });
    if (u.role === Role.DELIVERY_PARTNER && d.partnerId !== u.id) throw new ForbiddenException();
    if (d.status === DeliveryStatus.DELIVERED) throw new BadRequestException('Already delivered');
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
