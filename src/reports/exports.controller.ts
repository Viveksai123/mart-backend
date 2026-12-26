import { BadRequestException, Controller, Get, Query, Res } from '@nestjs/common';
import { CommissionType, LedgerStatus, OrderStatus, Prisma, Role } from '@prisma/client';
import ExcelJS from 'exceljs';
import type { Response } from 'express';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { toNum } from '../common/utils';
import { PrismaService } from '../prisma/prisma.service';

type Col = { header: string; key: string; width?: number; money?: boolean; date?: boolean };

const BRAND = 'FF124D3A';
const METHOD: Record<string, string> = { DOORSTEP: 'Doorstep', COLLECTION: 'Collection point', SHOP_PICKUP: 'Shop pickup' };
const TYPE: Record<CommissionType, string> = {
  REFERRAL: 'Referral', SERVICE_FEE: 'Village service fee', MANAGEMENT_FEE: 'Mandal management fee',
  DELIVERY_FEE: 'Delivery fee', BONUS: 'Bonus', REVERSAL: 'Reversal',
};
const pretty = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');

/** Adds a formatted sheet: bold brand header, frozen first row, filters, ₹ and date formats */
function addSheet(wb: ExcelJS.Workbook, name: string, cols: Col[], rows: Record<string, unknown>[]) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = cols.map((c) => ({ header: c.header, key: c.key, width: c.width ?? Math.max(12, c.header.length + 4) }));
  rows.forEach((r) => ws.addRow(r));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
  head.alignment = { vertical: 'middle' };
  head.height = 20;
  cols.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    if (c.money) col.numFmt = '₹#,##0.00;[Red]-₹#,##0.00';
    if (c.date) col.numFmt = 'dd-mmm-yyyy hh:mm';
  });
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  return ws;
}

function range(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
  const f = from ? new Date(`${from}T00:00:00+05:30`) : undefined;
  const t = to ? new Date(`${to}T23:59:59.999+05:30`) : undefined;
  if ((f && isNaN(+f)) || (t && isNaN(+t))) throw new BadRequestException('Dates must be YYYY-MM-DD');
  return f || t ? { ...(f ? { gte: f } : {}), ...(t ? { lte: t } : {}) } : undefined;
}

/**
 * Excel downloads for the admin:
 *  1. orders-payments.xlsx  – every order, its items and its payments
 *  2. referrals-points-commissions.xlsx – who referred whom, shopping-credit points, commission ledger
 * Commissions and points are only created after an order is DELIVERED and PAID.
 */
@Controller('reports/export')
@Roles(Role.ACCOUNTS_MANAGER)
export class ExportsController {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  private async send(res: Response, wb: ExcelJS.Workbook, name: string) {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'no-store');
    await wb.xlsx.write(res);
    res.end();
  }

  @Get('orders')
  async orders(@CurrentUser() u: AuthUser, @Res() res: Response, @Query('from') from?: string, @Query('to') to?: string) {
    const createdAt = range(from, to);
    const orders = await this.prisma.order.findMany({
      where: createdAt ? { createdAt } : {},
      orderBy: { createdAt: 'asc' },
      include: {
        items: { include: { product: { select: { sku: true } } } },
        payments: { orderBy: { createdAt: 'asc' } },
        user: { select: { email: true } },
        village: { include: { mandal: { include: { district: true } } } },
        zone: { select: { name: true } },
        warehouse: { select: { code: true, name: true } },
        pickupPoint: { select: { name: true } },
        delivery: { include: { partner: { select: { name: true } } } },
        referrer: { select: { name: true, referralCode: true } },
        createdBy: { select: { name: true, referralCode: true } },
      },
    });
    const verifierIds = [...new Set(orders.flatMap((o) => o.payments.map((p) => p.verifiedById)).filter(Boolean))] as string[];
    const verifiers = new Map((await this.prisma.user.findMany({ where: { id: { in: verifierIds } }, select: { id: true, name: true } })).map((v) => [v.id, v.name]));

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Mana Family Mart';
    wb.created = new Date();

    // Summary first so it opens on top
    const live = orders.filter((o) => o.status !== OrderStatus.CANCELLED && o.status !== OrderStatus.RETURNED && o.status !== OrderStatus.PAYMENT_REVIEW);
    const sum = (list: typeof orders, k: 'total' | 'deliveryFee' | 'discount' | 'subtotal') => list.reduce((s, o) => s + toNum(o[k]), 0);
    addSheet(wb, 'Summary', [{ header: 'Measure', key: 'k', width: 34 }, { header: 'Value', key: 'v', width: 18 }], [
      { k: 'Period', v: `${from || 'start'} to ${to || 'today'}` },
      { k: 'Orders (all)', v: orders.length },
      { k: 'Orders (excluding cancelled/returned)', v: live.length },
      { k: 'Delivered orders', v: orders.filter((o) => o.status === OrderStatus.DELIVERED).length },
      { k: 'Gross sales – excl. cancelled (₹)', v: sum(live, 'total') },
      { k: 'Paid amount (₹)', v: sum(live.filter((o) => o.paymentStatus === 'PAID'), 'total') },
      { k: 'Awaiting payment verification (₹)', v: sum(live.filter((o) => o.paymentStatus === 'SUBMITTED'), 'total') },
      { k: 'Unpaid (₹)', v: sum(live.filter((o) => o.paymentStatus === 'PENDING' || o.paymentStatus === 'FAILED'), 'total') },
      { k: 'Discounts given (₹)', v: sum(live, 'discount') },
      { k: 'Delivery fees charged (₹)', v: sum(live, 'deliveryFee') },
      { k: 'Generated', v: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) },
    ]);

    addSheet(wb, 'Orders', [
      { header: 'Order no', key: 'orderNo', width: 16 }, { header: 'Placed', key: 'createdAt', date: true, width: 18 },
      { header: 'Status', key: 'status' }, { header: 'Customer', key: 'customer', width: 22 }, { header: 'Email', key: 'email', width: 26 },
      { header: 'Mobile', key: 'phone' }, { header: 'Address', key: 'address', width: 34 }, { header: 'Pincode', key: 'pincode' },
      { header: 'Village', key: 'village' }, { header: 'Mandal', key: 'mandal' }, { header: 'District', key: 'district' },
      { header: 'Zone', key: 'zone' }, { header: 'Warehouse', key: 'warehouse' }, { header: 'Delivery method', key: 'method', width: 18 },
      { header: 'Pickup point', key: 'pickup', width: 20 }, { header: 'Latitude', key: 'lat' }, { header: 'Longitude', key: 'lng' },
      { header: 'Items', key: 'itemCount' }, { header: 'Subtotal', key: 'subtotal', money: true }, { header: 'Discount', key: 'discount', money: true },
      { header: 'Coupon', key: 'coupon' }, { header: 'Credits used (pts)', key: 'pointsUsed' }, { header: 'Delivery fee', key: 'deliveryFee', money: true },
      { header: 'Total', key: 'total', money: true }, { header: 'Payment method', key: 'payMethod' }, { header: 'Payment status', key: 'payStatus' },
      { header: 'UTR', key: 'utr', width: 16 }, { header: 'Verified at', key: 'verifiedAt', date: true, width: 18 }, { header: 'Verified by', key: 'verifiedBy', width: 18 },
      { header: 'Invoice no', key: 'invoiceNo', width: 20 }, { header: 'Invoice emailed', key: 'invoiceSentAt', date: true, width: 18 },
      { header: 'Delivery partner', key: 'partner', width: 18 }, { header: 'Delivered at', key: 'deliveredAt', date: true, width: 18 },
      { header: 'Credits earned (pts)', key: 'pointsEarned' }, { header: 'Referred by', key: 'referrer', width: 22 }, { header: 'Placed by associate', key: 'createdBy', width: 22 },
    ], orders.map((o) => {
      const paid = [...o.payments].reverse().find((p) => p.status === 'PAID') ?? o.payments[o.payments.length - 1];
      return {
        orderNo: o.orderNo, createdAt: o.createdAt, status: pretty(o.status), customer: o.customerName, email: o.user.email, phone: o.phone,
        address: o.addressLine, pincode: o.pincode, village: o.village?.name, mandal: o.village?.mandal.name, district: o.village?.mandal.district.name,
        zone: o.zone?.name, warehouse: o.warehouse ? `${o.warehouse.name} (${o.warehouse.code})` : '', method: METHOD[o.deliveryMethod], pickup: o.pickupPoint?.name,
        lat: o.latitude, lng: o.longitude, itemCount: o.items.reduce((s, i) => s + i.qty, 0),
        subtotal: toNum(o.subtotal), discount: toNum(o.discount), coupon: o.couponCode, pointsUsed: o.pointsUsed, deliveryFee: toNum(o.deliveryFee), total: toNum(o.total),
        payMethod: o.paymentMethod === 'COD' ? 'Cash on delivery' : 'UPI', payStatus: pretty(o.paymentStatus), utr: paid?.utr, verifiedAt: paid?.verifiedAt,
        verifiedBy: paid?.verifiedById ? verifiers.get(paid.verifiedById) : '', invoiceNo: o.invoiceNo, invoiceSentAt: o.invoiceSentAt,
        partner: o.delivery?.partner?.name, deliveredAt: o.deliveredAt, pointsEarned: o.pointsEarned,
        referrer: o.referrer ? `${o.referrer.name} (${o.referrer.referralCode})` : '', createdBy: o.createdBy ? `${o.createdBy.name} (${o.createdBy.referralCode})` : '',
      };
    }));

    addSheet(wb, 'Order items', [
      { header: 'Order no', key: 'orderNo', width: 16 }, { header: 'Placed', key: 'createdAt', date: true, width: 18 }, { header: 'Order status', key: 'status' },
      { header: 'SKU', key: 'sku' }, { header: 'Product', key: 'name', width: 30 }, { header: 'Unit', key: 'unit' }, { header: 'Qty', key: 'qty' },
      { header: 'MRP', key: 'mrp', money: true }, { header: 'Price', key: 'price', money: true }, { header: 'Line total', key: 'total', money: true },
    ], orders.flatMap((o) => o.items.map((i) => ({
      orderNo: o.orderNo, createdAt: o.createdAt, status: pretty(o.status), sku: i.product?.sku, name: i.name, unit: i.unit, qty: i.qty,
      mrp: toNum(i.mrp), price: toNum(i.price), total: toNum(i.total),
    }))));

    addSheet(wb, 'Payments', [
      { header: 'Order no', key: 'orderNo', width: 16 }, { header: 'Customer', key: 'customer', width: 22 }, { header: 'Method', key: 'method' },
      { header: 'Amount', key: 'amount', money: true }, { header: 'Status', key: 'status' }, { header: 'UTR', key: 'utr', width: 16 },
      { header: 'Created', key: 'createdAt', date: true, width: 18 }, { header: 'Verified at', key: 'verifiedAt', date: true, width: 18 },
      { header: 'Verified by', key: 'verifiedBy', width: 18 }, { header: 'Note', key: 'note', width: 30 },
    ], orders.flatMap((o) => o.payments.map((p) => ({
      orderNo: o.orderNo, customer: o.customerName, method: p.method === 'COD' ? 'Cash on delivery' : 'UPI', amount: toNum(p.amount), status: pretty(p.status),
      utr: p.utr, createdAt: p.createdAt, verifiedAt: p.verifiedAt, verifiedBy: p.verifiedById ? verifiers.get(p.verifiedById) : '', note: p.note,
    }))));

    await this.audit.log(u.id, 'EXPORT', 'Report', 'orders-payments', { from, to, rows: orders.length });
    await this.send(res, wb, `orders-payments_${from || 'all'}_${to || new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  @Get('referrals')
  async referrals(@CurrentUser() u: AuthUser, @Res() res: Response, @Query('from') from?: string, @Query('to') to?: string) {
    const createdAt = range(from, to);
    const [users, ledger, pointOrders] = await Promise.all([
      this.prisma.user.findMany({
        orderBy: { createdAt: 'asc' },
        select: {
          id: true, name: true, email: true, phone: true, role: true, referralCode: true, loyaltyPoints: true, createdAt: true, isActive: true,
          village: { select: { name: true } },
          referredBy: { select: { name: true, referralCode: true } },
          _count: { select: { referrals: true } },
          orders: { where: { status: OrderStatus.DELIVERED }, select: { total: true, pointsEarned: true, pointsUsed: true } },
        },
      }),
      this.prisma.commissionLedger.findMany({
        where: createdAt ? { createdAt } : {},
        orderBy: { createdAt: 'asc' },
        include: { user: { select: { name: true, email: true, role: true, referralCode: true } }, order: { select: { orderNo: true, deliveredAt: true } } },
      }),
      this.prisma.order.findMany({
        where: { OR: [{ pointsEarned: { gt: 0 } }, { pointsUsed: { gt: 0 } }], ...(createdAt ? { createdAt } : {}) },
        orderBy: { createdAt: 'asc' },
        select: { orderNo: true, createdAt: true, deliveredAt: true, status: true, customerName: true, total: true, pointsEarned: true, pointsUsed: true, user: { select: { email: true } } },
      }),
    ]);
    const settings = Object.fromEntries((await this.prisma.setting.findMany()).map((s) => [s.key, s.value]));
    const pointValue = Number(settings.loyalty_point_value ?? 1) || 1;

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Mana Family Mart';
    wb.created = new Date();

    // Summary per person (commission totals by status)
    const byUser = new Map<string, { name: string; email: string; role: string; code: string; pending: number; approved: number; reversed: number }>();
    for (const e of ledger) {
      const r = byUser.get(e.userId) ?? { name: e.user.name, email: e.user.email, role: pretty(e.user.role), code: e.user.referralCode, pending: 0, approved: 0, reversed: 0 };
      const amt = toNum(e.amount);
      if (e.status === LedgerStatus.PENDING) r.pending += amt;
      else if (e.status === LedgerStatus.APPROVED) r.approved += amt;
      else r.reversed += amt;
      byUser.set(e.userId, r);
    }
    addSheet(wb, 'Commission summary', [
      { header: 'Person', key: 'name', width: 22 }, { header: 'Email', key: 'email', width: 26 }, { header: 'Role', key: 'role', width: 18 }, { header: 'ID / code', key: 'code' },
      { header: 'Pending approval', key: 'pending', money: true, width: 16 }, { header: 'Approved (net)', key: 'approved', money: true, width: 16 }, { header: 'Reversed', key: 'reversed', money: true },
    ], [...byUser.values()].sort((a, b) => b.approved + b.pending - (a.approved + a.pending)));

    addSheet(wb, 'Commission ledger', [
      { header: 'Date', key: 'createdAt', date: true, width: 18 }, { header: 'Person', key: 'name', width: 22 }, { header: 'Role', key: 'role', width: 18 },
      { header: 'Type', key: 'type', width: 20 }, { header: 'Order no', key: 'orderNo', width: 16 }, { header: 'Order delivered', key: 'deliveredAt', date: true, width: 18 },
      { header: 'Base amount', key: 'base', money: true }, { header: 'Rate %', key: 'rate' }, { header: 'Amount', key: 'amount', money: true },
      { header: 'Status', key: 'status' }, { header: 'Note', key: 'note', width: 40 },
    ], ledger.map((e) => ({
      createdAt: e.createdAt, name: e.user.name, role: pretty(e.user.role), type: TYPE[e.type], orderNo: e.order?.orderNo, deliveredAt: e.order?.deliveredAt,
      base: toNum(e.baseAmount), rate: e.rate !== null ? toNum(e.rate) : '', amount: toNum(e.amount), status: pretty(e.status), note: e.note,
    })));

    addSheet(wb, 'Referrals', [
      { header: 'Member', key: 'name', width: 22 }, { header: 'Email', key: 'email', width: 26 }, { header: 'Mobile', key: 'phone' }, { header: 'Role', key: 'role', width: 16 },
      { header: 'Invite code', key: 'code' }, { header: 'Village', key: 'village' }, { header: 'Joined', key: 'createdAt', date: true, width: 18 },
      { header: 'Referred by', key: 'referredBy', width: 22 }, { header: 'Referrer code', key: 'referredByCode' }, { header: 'Families invited', key: 'invited' },
      { header: 'Delivered orders', key: 'delivered' }, { header: 'Delivered sales', key: 'sales', money: true }, { header: 'Active', key: 'active' },
    ], users.map((x) => ({
      name: x.name, email: x.email, phone: x.phone, role: pretty(x.role), code: x.referralCode, village: x.village?.name, createdAt: x.createdAt,
      referredBy: x.referredBy?.name ?? '', referredByCode: x.referredBy?.referralCode ?? '', invited: x._count.referrals,
      delivered: x.orders.length, sales: x.orders.reduce((s, o) => s + toNum(o.total), 0), active: x.isActive ? 'Yes' : 'No',
    })));

    addSheet(wb, 'Credits by order', [
      { header: 'Order no', key: 'orderNo', width: 16 }, { header: 'Placed', key: 'createdAt', date: true, width: 18 }, { header: 'Delivered', key: 'deliveredAt', date: true, width: 18 },
      { header: 'Status', key: 'status' }, { header: 'Customer', key: 'customer', width: 22 }, { header: 'Email', key: 'email', width: 26 },
      { header: 'Order total', key: 'total', money: true }, { header: 'Points earned', key: 'earned' }, { header: 'Points used', key: 'used' },
      { header: 'Value used (₹)', key: 'usedValue', money: true },
    ], pointOrders.map((o) => ({
      orderNo: o.orderNo, createdAt: o.createdAt, deliveredAt: o.deliveredAt, status: pretty(o.status), customer: o.customerName, email: o.user.email,
      total: toNum(o.total), earned: o.pointsEarned, used: o.pointsUsed, usedValue: o.pointsUsed * pointValue,
    })));

    addSheet(wb, 'Credit balances', [
      { header: 'Member', key: 'name', width: 22 }, { header: 'Email', key: 'email', width: 26 }, { header: 'Invite code', key: 'code' },
      { header: 'Earned on delivered orders', key: 'earned', width: 24 }, { header: 'Used on delivered orders', key: 'used', width: 24 },
      { header: 'Current balance (pts)', key: 'balance', width: 20 }, { header: 'Balance value (₹)', key: 'value', money: true, width: 18 },
    ], users.filter((x) => x.loyaltyPoints > 0 || x.orders.some((o) => o.pointsEarned || o.pointsUsed)).map((x) => ({
      name: x.name, email: x.email, code: x.referralCode,
      earned: x.orders.reduce((s, o) => s + o.pointsEarned, 0), used: x.orders.reduce((s, o) => s + o.pointsUsed, 0),
      balance: x.loyaltyPoints, value: x.loyaltyPoints * pointValue,
    })));

    await this.audit.log(u.id, 'EXPORT', 'Report', 'referrals-points-commissions', { from, to });
    await this.send(res, wb, `referrals-points-commissions_${from || 'all'}_${to || new Date().toISOString().slice(0, 10)}.xlsx`);
  }
}
