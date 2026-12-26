import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { ComplaintStatus, OrderStatus, PaymentStatus, Prisma, ReturnStatus, Role, StockMovementType } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsEnum, IsNumber, IsOptional, IsString, Length, Min } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { CommissionEngine } from '../commissions/commission-engine.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { toNum } from '../common/utils';
import { OrdersService } from '../orders/orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { ci, pageArgs, paged } from '../common/paging';

class ReturnDto {
  @IsString() orderId!: string;
  @IsString() @Length(5, 500) reason!: string;
}
class ResolveReturnDto {
  @IsEnum(ReturnStatus) status!: ReturnStatus;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) refundAmount?: number;
  @IsOptional() @IsString() adminNote?: string;
}
class ComplaintDto {
  @IsOptional() @IsString() orderId?: string;
  @IsString() @Length(3, 120) subject!: string;
  @IsString() @Length(5, 2000) message!: string;
}
class ComplaintUpdateDto {
  @IsEnum(ComplaintStatus) status!: ComplaintStatus;
  @IsOptional() @IsString() response?: string;
}

@Controller()
export class SupportController {
  constructor(
    private prisma: PrismaService,
    private orders: OrdersService,
    private engine: CommissionEngine,
    private audit: AuditService,
  ) {}

  // ───── Returns & refunds ─────
  @Post('returns')
  async requestReturn(@Body() dto: ReturnDto, @CurrentUser() u: AuthUser) {
    const order = await this.prisma.order.findUnique({ where: { id: dto.orderId } });
    if (!order || order.userId !== u.id) throw new NotFoundException('Order not found');
    if (order.status !== OrderStatus.DELIVERED) throw new BadRequestException('Only delivered orders can be returned');
    if (order.deliveredAt && Date.now() - order.deliveredAt.getTime() > 7 * 864e5)
      throw new BadRequestException('Returns are accepted within 7 days of delivery');
    const open = await this.prisma.return.findFirst({ where: { orderId: order.id, status: { in: [ReturnStatus.REQUESTED, ReturnStatus.APPROVED] } } });
    if (open) throw new BadRequestException('A return request is already open for this order');
    const r = await this.prisma.return.create({ data: { orderId: order.id, userId: u.id, reason: dto.reason } });
    await this.audit.log(u.id, 'REQUEST', 'Return', r.id, dto);
    return r;
  }

  @Get('returns/mine')
  myReturns(@CurrentUser() u: AuthUser) {
    return this.prisma.return.findMany({ where: { userId: u.id }, include: { order: { select: { orderNo: true } } }, orderBy: { createdAt: 'desc' } });
  }

  @Roles(Role.WAREHOUSE_MANAGER, Role.ACCOUNTS_MANAGER)
  @Get('returns')
  returns(@Query('status') status?: ReturnStatus, @Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const where: Prisma.ReturnWhereInput = {
      status: status || undefined,
      ...(q ? { OR: [{ order: { orderNo: ci(q) } }, { user: { name: ci(q) } }, { user: { phone: ci(q) } }, { reason: ci(q) }] } : {}),
    };
    return paged(pageArgs(page, pageSize), () => this.prisma.return.count({ where }), (w) => this.prisma.return.findMany({
      where,
      ...w,
      orderBy: { createdAt: 'desc' },
      include: { order: { select: { orderNo: true, total: true, paymentMethod: true } }, user: { select: { name: true, phone: true } } },
    }));
  }

  /** APPROVED = accept & take stock back; REFUNDED = money returned (order RETURNED, commission reversed) */
  @Roles(Role.WAREHOUSE_MANAGER, Role.ACCOUNTS_MANAGER)
  @Patch('returns/:id')
  async resolveReturn(@Param('id') id: string, @Body() dto: ResolveReturnDto, @CurrentUser() u: AuthUser) {
    const r = await this.prisma.return.findUniqueOrThrow({ where: { id }, include: { order: true } });
    if (r.status === ReturnStatus.REFUNDED || r.status === ReturnStatus.REJECTED) throw new BadRequestException('Return already closed');
    await this.prisma.$transaction(async (tx) => {
      if (dto.status === ReturnStatus.APPROVED && r.status === ReturnStatus.REQUESTED) {
        await this.orders.restock(tx, r.orderId, u.id, `Return ${r.id}`, StockMovementType.RETURN);
      }
      if (dto.status === ReturnStatus.REFUNDED) {
        if (r.status === ReturnStatus.REQUESTED) await this.orders.restock(tx, r.orderId, u.id, `Return ${r.id}`, StockMovementType.RETURN);
        await this.engine.reverseOrder(tx, r.orderId, 'Returned & refunded');
        await tx.order.update({ where: { id: r.orderId }, data: { status: OrderStatus.RETURNED, paymentStatus: PaymentStatus.REFUNDED } });
      }
      await tx.return.update({
        where: { id },
        data: {
          status: dto.status,
          refundAmount: dto.refundAmount ?? (dto.status === ReturnStatus.REFUNDED ? toNum(r.order.total) : undefined),
          adminNote: dto.adminNote,
          resolvedAt: dto.status === ReturnStatus.REFUNDED || dto.status === ReturnStatus.REJECTED ? new Date() : undefined,
        },
      });
    });
    await this.audit.log(u.id, `RETURN_${dto.status}`, 'Return', id, dto);
    return this.prisma.return.findUnique({ where: { id } });
  }

  // ───── Complaints ─────
  @Post('complaints')
  async complain(@Body() dto: ComplaintDto, @CurrentUser() u: AuthUser) {
    const c = await this.prisma.complaint.create({ data: { ...dto, userId: u.id } });
    await this.audit.log(u.id, 'CREATE', 'Complaint', c.id);
    return c;
  }

  @Get('complaints/mine')
  mine(@CurrentUser() u: AuthUser) {
    return this.prisma.complaint.findMany({ where: { userId: u.id }, include: { order: { select: { orderNo: true } } }, orderBy: { createdAt: 'desc' } });
  }

  @Roles(Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER, Role.ACCOUNTS_MANAGER, Role.DISTRICT_MANAGER)
  @Get('complaints')
  complaints(@Query('status') status?: ComplaintStatus, @Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const where: Prisma.ComplaintWhereInput = {
      status: status || undefined,
      ...(q ? { OR: [{ subject: ci(q) }, { message: ci(q) }, { order: { orderNo: ci(q) } }, { user: { name: ci(q) } }, { user: { phone: ci(q) } }, { user: { email: ci(q) } }] } : {}),
    };
    return paged(pageArgs(page, pageSize), () => this.prisma.complaint.count({ where }), (w) => this.prisma.complaint.findMany({
      where,
      ...w,
      orderBy: { createdAt: 'desc' },
      include: { order: { select: { orderNo: true } }, user: { select: { name: true, phone: true, email: true } } },
    }));
  }

  @Roles(Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER, Role.ACCOUNTS_MANAGER, Role.DISTRICT_MANAGER)
  @Patch('complaints/:id')
  async updateComplaint(@Param('id') id: string, @Body() dto: ComplaintUpdateDto, @CurrentUser() u: AuthUser) {
    const c = await this.prisma.complaint.update({ where: { id }, data: dto });
    await this.audit.log(u.id, 'UPDATE', 'Complaint', id, dto);
    return c;
  }
}
