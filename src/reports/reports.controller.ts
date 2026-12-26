import { Controller, Get, Query } from '@nestjs/common';
import { OrderStatus, PaymentStatus, Prisma, Role } from '@prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { round2, toNum } from '../common/utils';
import { OrdersService } from '../orders/orders.service';
import { PrismaService } from '../prisma/prisma.service';

@Controller('reports')
@Roles(Role.DISTRICT_MANAGER, Role.MANDAL_COORDINATOR, Role.VILLAGE_COORDINATOR, Role.ACCOUNTS_MANAGER, Role.WAREHOUSE_MANAGER)
export class ReportsController {
  constructor(private prisma: PrismaService, private orders: OrdersService) {}

  @Get('dashboard')
  async dashboard(@CurrentUser() u: AuthUser, @Query('days') daysQ?: string) {
    const days = Math.min(Math.max(Number(daysQ) || 30, 7), 365);
    const scope = await this.orders.scope(u);
    const since = new Date(Date.now() - days * 864e5);
    since.setHours(0, 0, 0, 0);
    const valid: Prisma.OrderWhereInput = { AND: [scope, { status: { notIn: [OrderStatus.CANCELLED, OrderStatus.RETURNED, OrderStatus.PAYMENT_REVIEW] } }] };

    const [revenue, byStatus, pendingPayments, customers, recent, topItems, lowStock, openComplaints, pendingPayouts] = await Promise.all([
      this.prisma.order.aggregate({ where: { AND: [valid, { paymentStatus: PaymentStatus.PAID }] }, _sum: { total: true }, _count: true }),
      this.prisma.order.groupBy({ by: ['status'], where: scope, _count: true }),
      this.prisma.order.count({ where: { AND: [scope, { paymentStatus: PaymentStatus.SUBMITTED }] } }),
      this.prisma.user.count({ where: { role: Role.CUSTOMER } }),
      this.prisma.order.findMany({
        where: { AND: [valid, { createdAt: { gte: since } }] },
        select: { total: true, createdAt: true, villageId: true, village: { select: { name: true, mandal: { select: { name: true, district: { select: { name: true } } } } } } },
      }),
      this.prisma.orderItem.groupBy({
        by: ['productId', 'name'],
        where: { order: valid },
        _sum: { qty: true, total: true },
        orderBy: { _sum: { total: 'desc' } },
        take: 8,
      }),
      this.prisma.product.findMany({ where: { isActive: true }, select: { stock: true, lowStockThreshold: true } }),
      this.prisma.complaint.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      this.prisma.payout.count({ where: { status: 'REQUESTED' } }),
    ]);

    // Daily sales series
    const daily = new Map<string, { date: string; sales: number; orders: number }>();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
      daily.set(d, { date: d, sales: 0, orders: 0 });
    }
    const group = (key: (o: (typeof recent)[number]) => string | undefined) => {
      const m = new Map<string, number>();
      for (const o of recent) {
        const k = key(o) ?? 'Unassigned';
        m.set(k, round2((m.get(k) ?? 0) + toNum(o.total)));
      }
      return [...m.entries()].map(([name, sales]) => ({ name, sales })).sort((a, b) => b.sales - a.sales).slice(0, 10);
    };
    for (const o of recent) {
      const d = daily.get(o.createdAt.toISOString().slice(0, 10));
      if (d) {
        d.sales = round2(d.sales + toNum(o.total));
        d.orders++;
      }
    }

    return {
      totals: {
        revenue: round2(toNum(revenue._sum.total)),
        paidOrders: revenue._count,
        periodSales: round2(recent.reduce((s, o) => s + toNum(o.total), 0)),
        periodOrders: recent.length,
        pendingPayments,
        customers,
        lowStock: lowStock.filter((p) => p.stock <= p.lowStockThreshold).length,
        openComplaints,
        pendingPayouts,
      },
      byStatus: byStatus.map((s) => ({ status: s.status, count: s._count })),
      daily: [...daily.values()],
      byDistrict: group((o) => o.village?.mandal.district.name),
      byMandal: group((o) => o.village?.mandal.name),
      byVillage: group((o) => o.village?.name),
      topProducts: topItems.map((t) => ({ name: t.name, qty: t._sum.qty ?? 0, sales: round2(toNum(t._sum.total)) })),
    };
  }
}
