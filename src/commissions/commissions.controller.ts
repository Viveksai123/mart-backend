import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { CommissionType, LedgerStatus, OrderStatus, PayoutStatus, Prisma, Role } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsEnum, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { round2, toNum } from '../common/utils';
import { PrismaService } from '../prisma/prisma.service';
import { CommissionEngine } from './commission-engine.service';
import { ci, pageArgs, paged } from '../common/paging';

class RuleDto {
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(20) ratePercent?: number | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) fixedAmount?: number | null;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
class ApproveDto {
  @IsArray() @IsString({ each: true }) ids!: string[];
}
class PayoutRequestDto {
  @Type(() => Number) @IsNumber() @Min(1) amount!: number;
  @Matches(/^[\w.\-]{2,}@[a-zA-Z]{2,}$/, { message: 'Enter a valid UPI ID (e.g. name@okaxis)' }) upiId!: string;
}
class PayoutProcessDto {
  @IsEnum(PayoutStatus) status!: PayoutStatus;
  @IsOptional() @IsString() reference?: string;
  @IsOptional() @IsString() note?: string;
}
class FeeStatusDto {
  @IsEnum(LedgerStatus) status!: LedgerStatus;
}
class ManualEntryDto {
  @IsString() userId!: string;
  @IsEnum([CommissionType.BONUS, CommissionType.SERVICE_FEE, CommissionType.MANAGEMENT_FEE]) type!: CommissionType;
  @Type(() => Number) @IsNumber() @Min(1) amount!: number;
  @IsString() note!: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}$/) period?: string;
}

@Controller('commissions')
export class CommissionsController {
  constructor(private prisma: PrismaService, private engine: CommissionEngine, private audit: AuditService) {}

  // ───── Rules ─────
  @Get('rules')
  rules() {
    return this.prisma.commissionRule.findMany({ orderBy: { type: 'asc' } });
  }

  @Roles(Role.SUPER_ADMIN)
  @Put('rules/:type')
  async updateRule(@Param('type') type: CommissionType, @Body() dto: RuleDto, @CurrentUser() u: AuthUser) {
    if (type === CommissionType.REFERRAL && dto.ratePercent && dto.ratePercent > 2)
      throw new BadRequestException('Customer referral commission is capped at 2%');
    const r = await this.prisma.commissionRule.upsert({ where: { type }, create: { type, ...dto }, update: dto });
    await this.audit.log(u.id, 'UPDATE_RULE', 'CommissionRule', r.id, { type, ...dto });
    return r;
  }

  // ───── My earnings ─────
  @Get('me')
  async mine(@CurrentUser() u: AuthUser) {
    const [summary, ledger, payouts, fees] = await Promise.all([
      this.engine.summary(u.id),
      this.prisma.commissionLedger.findMany({
        where: { userId: u.id },
        orderBy: { createdAt: 'desc' },
        take: 200,
        include: { order: { select: { orderNo: true } } },
      }),
      this.prisma.payout.findMany({ where: { userId: u.id }, orderBy: { requestedAt: 'desc' } }),
      this.prisma.serviceFee.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' } }),
    ]);
    return { summary, ledger, payouts, fees };
  }

  /** Sales performance for the logged in associate */
  @Get('me/performance')
  async performance(@CurrentUser() u: AuthUser) {
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);
    const where: Prisma.OrderWhereInput = { referrerId: u.id, status: OrderStatus.DELIVERED };
    const [monthAgg, allAgg, customers, recent] = await Promise.all([
      this.prisma.order.aggregate({ where: { ...where, deliveredAt: { gte: monthStart } }, _sum: { total: true }, _count: true }),
      this.prisma.order.aggregate({ where, _sum: { total: true }, _count: true }),
      this.prisma.user.count({ where: { referredById: u.id } }),
      this.prisma.order.findMany({ where: { ...where, deliveredAt: { gte: sixMonthsAgo } }, select: { total: true, deliveredAt: true } }),
    ]);
    const months: { month: string; sales: number }[] = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const sales = recent
        .filter((o) => o.deliveredAt && o.deliveredAt.getFullYear() === d.getFullYear() && o.deliveredAt.getMonth() === d.getMonth())
        .reduce((s, o) => s + toNum(o.total), 0);
      months.push({ month: key, sales: round2(sales) });
    }
    return {
      monthlyTarget: toNum(me.monthlyTarget),
      monthSales: round2(toNum(monthAgg._sum.total)),
      monthOrders: monthAgg._count,
      totalSales: round2(toNum(allAgg._sum.total)),
      totalOrders: allAgg._count,
      customers,
      months,
    };
  }

  @Post('payouts')
  async requestPayout(@Body() dto: PayoutRequestDto, @CurrentUser() u: AuthUser) {
    const { available } = await this.engine.summary(u.id);
    if (dto.amount > available) throw new BadRequestException(`You can request up to ₹${available}`);
    const p = await this.prisma.payout.create({ data: { userId: u.id, amount: round2(dto.amount), upiId: dto.upiId } });
    await this.audit.log(u.id, 'REQUEST', 'Payout', p.id, dto);
    return p;
  }

  // ───── Admin / Accounts ─────
  @Roles(Role.ACCOUNTS_MANAGER)
  @Get('ledger')
  ledger(
    @Query('status') status?: LedgerStatus, @Query('userId') userId?: string, @Query('type') type?: CommissionType,
    @Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string,
  ) {
    const where: Prisma.CommissionLedgerWhereInput = {
      status: status || undefined, userId: userId || undefined, type: type || undefined,
      ...(q ? { OR: [{ user: { name: ci(q) } }, { user: { email: ci(q) } }, { user: { referralCode: ci(q) } }, { order: { orderNo: ci(q) } }, { note: ci(q) }] } : {}),
    };
    return paged(pageArgs(page, pageSize), () => this.prisma.commissionLedger.count({ where }), (w) => this.prisma.commissionLedger.findMany({
      where,
      ...w,
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { name: true, email: true, role: true, referralCode: true } }, order: { select: { orderNo: true, status: true } } },
    }), 500);
  }

  @Roles(Role.ACCOUNTS_MANAGER)
  @Post('ledger/approve')
  async approve(@Body() dto: ApproveDto, @CurrentUser() u: AuthUser) {
    // Only approve entries whose order is still delivered (guards against approving stale entries)
    const res = await this.prisma.commissionLedger.updateMany({
      where: { id: { in: dto.ids }, status: LedgerStatus.PENDING, OR: [{ orderId: null }, { order: { status: OrderStatus.DELIVERED } }] },
      data: { status: LedgerStatus.APPROVED, approvedById: u.id },
    });
    await this.audit.log(u.id, 'APPROVE', 'CommissionLedger', undefined, { ids: dto.ids, count: res.count });
    return res;
  }

  /** Manual bonus / approved fee (e.g. district manager performance bonus) */
  @Roles(Role.SUPER_ADMIN)
  @Post('ledger/manual')
  async manual(@Body() dto: ManualEntryDto, @CurrentUser() u: AuthUser) {
    if (dto.type === CommissionType.BONUS) {
      const e = await this.prisma.commissionLedger.create({
        data: { userId: dto.userId, type: dto.type, amount: round2(dto.amount), note: dto.note, status: LedgerStatus.PENDING },
      });
      await this.audit.log(u.id, 'CREATE', 'CommissionLedger', e.id, dto);
      return e;
    }
    const f = await this.prisma.serviceFee.create({
      data: {
        userId: dto.userId,
        amount: round2(dto.amount),
        description: dto.note,
        period: dto.period || new Date().toISOString().slice(0, 7),
      },
    });
    await this.audit.log(u.id, 'CREATE', 'ServiceFee', f.id, dto);
    return f;
  }

  @Roles(Role.ACCOUNTS_MANAGER)
  @Get('service-fees')
  serviceFees(@Query('status') status?: LedgerStatus, @Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const where: Prisma.ServiceFeeWhereInput = {
      status: status || undefined,
      ...(q ? { OR: [{ user: { name: ci(q) } }, { user: { email: ci(q) } }, { description: ci(q) }, { period: ci(q) }] } : {}),
    };
    return paged(pageArgs(page, pageSize), () => this.prisma.serviceFee.count({ where }), (w) => this.prisma.serviceFee.findMany({
      where,
      ...w,
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { name: true, email: true, role: true } } },
    }));
  }

  @Roles(Role.ACCOUNTS_MANAGER)
  @Patch('service-fees/:id')
  async approveFee(@Param('id') id: string, @Body() body: FeeStatusDto, @CurrentUser() u: AuthUser) {
    const f = await this.prisma.serviceFee.update({ where: { id }, data: { status: body.status, approvedById: u.id } });
    await this.audit.log(u.id, body.status, 'ServiceFee', id);
    return f;
  }

  @Roles(Role.ACCOUNTS_MANAGER)
  @Get('payouts')
  payouts(@Query('status') status?: PayoutStatus, @Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const where: Prisma.PayoutWhereInput = {
      status: status || undefined,
      ...(q ? { OR: [{ user: { name: ci(q) } }, { user: { email: ci(q) } }, { user: { phone: ci(q) } }, { upiId: ci(q) }] } : {}),
    };
    return paged(pageArgs(page, pageSize), () => this.prisma.payout.count({ where }), (w) => this.prisma.payout.findMany({
      where,
      ...w,
      orderBy: { requestedAt: 'desc' },
      include: { user: { select: { name: true, email: true, role: true, phone: true, referralCode: true } } },
    }));
  }

  @Roles(Role.ACCOUNTS_MANAGER)
  @Patch('payouts/:id')
  async processPayout(@Param('id') id: string, @Body() dto: PayoutProcessDto, @CurrentUser() u: AuthUser) {
    const cur = await this.prisma.payout.findUniqueOrThrow({ where: { id } });
    if (cur.status === PayoutStatus.PAID || cur.status === PayoutStatus.REJECTED)
      throw new BadRequestException('This payout is already closed');
    if (dto.status === PayoutStatus.PAID && !dto.reference) throw new BadRequestException('Enter the UPI/bank reference number');
    const p = await this.prisma.payout.update({
      where: { id },
      data: { status: dto.status, reference: dto.reference, note: dto.note, processedById: u.id, processedAt: new Date() },
    });
    await this.audit.log(u.id, `PAYOUT_${dto.status}`, 'Payout', id, dto);
    return p;
  }
}
