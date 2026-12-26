import { Injectable, Logger } from '@nestjs/common';
import { CommissionType, LedgerStatus, OrderStatus, PaymentStatus, PayoutStatus, Prisma, Role } from '@prisma/client';
import { round2, toNum } from '../common/utils';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';

type Tx = Prisma.TransactionClient;

/**
 * Transparent commission engine.
 *  - Commission is calculated ONLY on completed (DELIVERED) and PAID orders,
 *    on the eligible net amount (after coupon / points discount, excluding delivery fee).
 *  - Cancellations, returns and refunds reverse the commission.
 *  - There is NO commission for recruitment, joining fees or downline membership:
 *    every entry is tied to a real order.
 */
@Injectable()
export class CommissionEngine {
  private logger = new Logger('CommissionEngine');
  constructor(private prisma: PrismaService, private settings: SettingsService) {}

  private async rules(tx: Tx) {
    const rows = await tx.commissionRule.findMany({ where: { isActive: true } });
    return new Map(rows.map((r) => [r.type, r]));
  }

  /** Called when an order becomes DELIVERED + PAID. Idempotent. */
  async processCompletedOrder(tx: Tx, orderId: string) {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: { include: { product: true } }, delivery: true, village: true, user: true },
    });
    if (order.commissionProcessed) return;
    if (order.status !== OrderStatus.DELIVERED || order.paymentStatus !== PaymentStatus.PAID) return;

    const rules = await this.rules(tx);
    const subtotal = toNum(order.subtotal);
    const discount = toNum(order.discount); // includes coupon + loyalty points
    const eligibleGross = order.items.filter((i) => i.product.commissionEligible).reduce((s, i) => s + toNum(i.total), 0);
    const netFactor = subtotal > 0 ? Math.max(0, (subtotal - discount) / subtotal) : 0;
    const eligibleNet = round2(eligibleGross * netFactor);

    const entries: Prisma.CommissionLedgerCreateManyInput[] = [];
    const pct = (type: CommissionType, userId: string | null | undefined, note: string) => {
      const rule = rules.get(type);
      if (!userId || !rule?.ratePercent) return;
      const rate = toNum(rule.ratePercent);
      const amount = round2((eligibleNet * rate) / 100);
      if (amount > 0)
        entries.push({ userId, orderId, type, baseAmount: eligibleNet, rate, amount, note, status: LedgerStatus.PENDING });
    };

    // 1. Customer referrer / sales associate (never the buyer themself)
    // Disabled by default: the business plan forbids recruitment-linked payouts until legal review.
    const referralRewardsOn = (await this.settings.getAll()).referral_rewards_enabled === 'true';
    if (referralRewardsOn && order.referrerId && order.referrerId !== order.userId) {
      const ref = await tx.user.findUnique({ where: { id: order.referrerId } });
      if (ref?.isActive) pct(CommissionType.REFERRAL, ref.id, `Referral on order ${order.orderNo}`);
    }

    // 2. Village coordinator service fee / 3. Mandal coordinator management fee
    if (order.villageId) {
      const vc = await tx.user.findFirst({ where: { role: Role.VILLAGE_COORDINATOR, villageId: order.villageId, isActive: true } });
      if (vc && vc.id !== order.userId) pct(CommissionType.SERVICE_FEE, vc.id, `Village service fee – ${order.orderNo}`);
      const mandalId = order.village?.mandalId;
      if (mandalId) {
        const mc = await tx.user.findFirst({ where: { role: Role.MANDAL_COORDINATOR, mandalId, isActive: true } });
        if (mc && mc.id !== order.userId) pct(CommissionType.MANAGEMENT_FEE, mc.id, `Mandal management fee – ${order.orderNo}`);
      }
    }

    // 4. Delivery partner fixed payment
    const dRule = rules.get(CommissionType.DELIVERY_FEE);
    if (order.delivery?.partnerId && dRule) {
      const fee = order.delivery.fee !== null ? toNum(order.delivery.fee) : toNum(dRule.fixedAmount);
      if (fee > 0)
        entries.push({
          userId: order.delivery.partnerId,
          orderId,
          type: CommissionType.DELIVERY_FEE,
          baseAmount: 0,
          amount: fee,
          note: `Delivery of ${order.orderNo}`,
          status: LedgerStatus.PENDING,
        });
    }

    if (entries.length) await tx.commissionLedger.createMany({ data: entries });

    // Loyalty points for the customer
    const perHundred = await this.settings.num('loyalty_points_per_100');
    const points = Math.floor(((subtotal - discount) / 100) * perHundred);
    if (points > 0) await tx.user.update({ where: { id: order.userId }, data: { loyaltyPoints: { increment: points } } });

    await tx.order.update({ where: { id: orderId }, data: { commissionProcessed: true, pointsEarned: points } });
    this.logger.log(`Order ${order.orderNo}: ${entries.length} ledger entries, ${points} points`);
  }

  /** Reverse all commission for an order (cancel / return / refund). Idempotent. */
  async reverseOrder(tx: Tx, orderId: string, reason: string) {
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    const entries = await tx.commissionLedger.findMany({
      where: { orderId, type: { not: CommissionType.REVERSAL }, status: { not: LedgerStatus.REVERSED } },
    });
    for (const e of entries) {
      if (e.status === LedgerStatus.PENDING) {
        // not yet approved → simply void it
        await tx.commissionLedger.update({ where: { id: e.id }, data: { status: LedgerStatus.REVERSED, note: `${e.note ?? ''} | Reversed: ${reason}` } });
      } else {
        // already approved (may be paid out) → add a negative entry so the balance is corrected
        await tx.commissionLedger.update({ where: { id: e.id }, data: { status: LedgerStatus.REVERSED } });
        await tx.commissionLedger.create({
          data: {
            userId: e.userId,
            orderId,
            type: CommissionType.REVERSAL,
            baseAmount: e.baseAmount,
            rate: e.rate,
            amount: -toNum(e.amount),
            status: LedgerStatus.APPROVED,
            note: `Reversal of ${e.type} – ${order.orderNo}: ${reason}`,
          },
        });
      }
    }
    if (order.pointsEarned > 0) {
      await tx.user.update({ where: { id: order.userId }, data: { loyaltyPoints: { decrement: order.pointsEarned } } });
      await tx.order.update({ where: { id: orderId }, data: { pointsEarned: 0 } });
    }
  }

  /** Earnings summary for a user */
  async summary(userId: string) {
    const [byStatus, fees, payouts] = await Promise.all([
      this.prisma.commissionLedger.groupBy({ by: ['status'], where: { userId }, _sum: { amount: true } }),
      this.prisma.serviceFee.aggregate({ where: { userId, status: LedgerStatus.APPROVED }, _sum: { amount: true } }),
      this.prisma.payout.groupBy({ by: ['status'], where: { userId }, _sum: { amount: true } }),
    ]);
    const s = (st: LedgerStatus) => toNum(byStatus.find((b) => b.status === st)?._sum.amount);
    const p = (st: PayoutStatus) => toNum(payouts.find((b) => b.status === st)?._sum.amount);
    const approved = round2(s(LedgerStatus.APPROVED) + toNum(fees._sum.amount));
    const committed = p(PayoutStatus.REQUESTED) + p(PayoutStatus.APPROVED) + p(PayoutStatus.PAID);
    return {
      pending: round2(s(LedgerStatus.PENDING)),
      approved,
      paidOut: round2(p(PayoutStatus.PAID)),
      inProcess: round2(p(PayoutStatus.REQUESTED) + p(PayoutStatus.APPROVED)),
      available: round2(Math.max(0, approved - committed)),
    };
  }
}
