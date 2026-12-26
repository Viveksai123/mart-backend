import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  GroupOrderStatus, OrderStatus, OrderType, PaymentMethod, PaymentStatus, Prisma, Role, StockMovementType,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { CommissionEngine } from '../commissions/commission-engine.service';
import { STAFF_ROLES } from '../common/constants';
import { AuthUser } from '../common/types';
import { makeOrderNo, round2, toNum } from '../common/utils';
import { CouponsService } from '../coupons/coupons.service';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { isOrderWindowOpen } from '../common/order-window';
import { CreateOrderDto, DeliveryMethod } from './orders.dto';

/** Delivery method is kept as a readable prefix on the order notes (no schema change needed) */
const DELIVERY_LABEL: Record<DeliveryMethod, string> = {
  DOORSTEP: '',
  COLLECTION: '[Collection point]',
  SHOP_PICKUP: '[Shop pickup]',
};

type Tx = Prisma.TransactionClient;

export const ORDER_INCLUDE = {
  items: true,
  payments: { orderBy: { createdAt: 'desc' } },
  delivery: { include: { partner: { select: { id: true, name: true, phone: true } } } },
  user: { select: { id: true, name: true, email: true, phone: true } },
  createdBy: { select: { id: true, name: true, referralCode: true } },
  referrer: { select: { id: true, name: true, referralCode: true } },
  village: { include: { mandal: { include: { district: true } } } },
  groupOrder: { select: { id: true, name: true, code: true } },
  returns: true,
} satisfies Prisma.OrderInclude;

/** Allowed status transitions for staff */
const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: [OrderStatus.CONFIRMED, OrderStatus.CANCELLED],
  CONFIRMED: [OrderStatus.PACKED, OrderStatus.CANCELLED],
  PACKED: [OrderStatus.OUT_FOR_DELIVERY, OrderStatus.CANCELLED],
  OUT_FOR_DELIVERY: [OrderStatus.DELIVERED, OrderStatus.CANCELLED],
  DELIVERED: [OrderStatus.RETURNED],
  CANCELLED: [],
  RETURNED: [],
};

@Injectable()
export class OrdersService {
  constructor(
    private prisma: PrismaService,
    private settings: SettingsService,
    private coupons: CouponsService,
    private engine: CommissionEngine,
    private audit: AuditService,
  ) {}

  async create(actor: AuthUser, dto: CreateOrderDto) {
    // Who is the customer?
    let customerId = actor.id;
    let createdById: string | null = null;
    if (dto.customerId && dto.customerId !== actor.id) {
      const allowed: Role[] = [Role.SALES_ASSOCIATE, Role.VILLAGE_COORDINATOR, Role.MANDAL_COORDINATOR, Role.DISTRICT_MANAGER, Role.SUPER_ADMIN];
      if (!allowed.includes(actor.role)) throw new ForbiddenException('You cannot order for another customer');
      customerId = dto.customerId;
      createdById = actor.id;
    }
    const customer = await this.prisma.user.findUnique({ where: { id: customerId } });
    if (!customer || !customer.isActive) throw new BadRequestException('Customer not found');

    // Business-plan rules: order window, payment method, delivery method
    const cfg = await this.settings.getAll();
    if (cfg.order_window_enforced === 'true' && actor.role !== Role.SUPER_ADMIN && !isOrderWindowOpen(cfg.order_days, cfg.order_cutoff_time))
      throw new BadRequestException('Orders are closed right now. Please order during the weekly order window shown on the website.');
    if (dto.paymentMethod === PaymentMethod.COD && cfg.cod_enabled !== 'true')
      throw new BadRequestException('Please pay by UPI. Cash on Delivery is not available.');
    const deliveryMethod = dto.deliveryMethod ?? 'DOORSTEP';
    if (deliveryMethod === 'COLLECTION' && cfg.collection_enabled !== 'true') throw new BadRequestException('Collection point pickup is not available');
    if (deliveryMethod === 'SHOP_PICKUP' && cfg.shop_pickup_enabled !== 'true') throw new BadRequestException('Shop pickup is not available');

    // Referral attribution: the associate who placed the order, else the customer's referrer.
    let referrerId: string | null = createdById ?? customer.referredById;
    if (referrerId === customer.id) referrerId = null; // no self-referral

    // Group order checks
    let group: Awaited<ReturnType<typeof this.prisma.groupOrder.findUnique>> = null;
    if (dto.groupOrderId) {
      group = await this.prisma.groupOrder.findUnique({ where: { id: dto.groupOrderId } });
      if (!group) throw new BadRequestException('Group order not found');
      if (group.status !== GroupOrderStatus.OPEN || group.closesAt < new Date())
        throw new BadRequestException('This group order is closed');
    }

    // Merge duplicate lines & load products
    const qtyMap = new Map<string, number>();
    for (const i of dto.items) qtyMap.set(i.productId, (qtyMap.get(i.productId) ?? 0) + i.qty);
    const products = await this.prisma.product.findMany({ where: { id: { in: [...qtyMap.keys()] }, isActive: true } });
    if (products.length !== qtyMap.size) throw new BadRequestException('Some products are no longer available. Please refresh your cart.');

    const lines = products.map((p) => {
      const qty = qtyMap.get(p.id)!;
      if (p.stock < qty) throw new BadRequestException(`Only ${p.stock} left for ${p.name}`);
      const price = group && p.groupPrice ? toNum(p.groupPrice) : toNum(p.price);
      return { product: p, qty, price, total: round2(price * qty) };
    });
    const subtotal = round2(lines.reduce((s, l) => s + l.total, 0));

    // Coupon
    let couponDiscount = 0;
    let couponCode: string | null = null;
    let couponId: string | null = null;
    if (dto.couponCode) {
      const { coupon, discount } = await this.coupons.evaluate(dto.couponCode, subtotal);
      couponDiscount = discount;
      couponCode = coupon.code;
      couponId = coupon.id;
    }

    // Loyalty points
    let pointsUsed = 0;
    let pointsDiscount = 0;
    if (dto.pointsToUse && dto.pointsToUse > 0) {
      const pointValue = await this.settings.num('loyalty_point_value');
      const maxPct = await this.settings.num('loyalty_max_redeem_percent');
      const maxPoints = Math.floor(((subtotal - couponDiscount) * maxPct) / 100 / (pointValue || 1));
      pointsUsed = Math.min(dto.pointsToUse, customer.loyaltyPoints, maxPoints);
      pointsDiscount = round2(pointsUsed * pointValue);
    }

    const discount = round2(couponDiscount + pointsDiscount);
    const deliveryFeeSetting = await this.settings.num('delivery_fee');
    const freeAbove = await this.settings.num('free_delivery_above');
    // Group orders are delivered together to the village – no per-family delivery fee
    const deliveryFee = group ? 0
      : deliveryMethod !== 'DOORSTEP' ? Number(cfg.pickup_fee || 0)
      : subtotal - discount >= freeAbove ? 0 : deliveryFeeSetting;
    const total = round2(subtotal - discount + deliveryFee);

    const order = await this.prisma.$transaction(async (tx) => {
      for (const l of lines) {
        // atomic stock check & decrement (prevents overselling)
        const res = await tx.product.updateMany({ where: { id: l.product.id, stock: { gte: l.qty } }, data: { stock: { decrement: l.qty } } });
        if (res.count === 0) throw new BadRequestException(`${l.product.name} just went out of stock`);
      }
      if (pointsUsed > 0) {
        const res = await tx.user.updateMany({ where: { id: customer.id, loyaltyPoints: { gte: pointsUsed } }, data: { loyaltyPoints: { decrement: pointsUsed } } });
        if (res.count === 0) throw new BadRequestException('Not enough loyalty points');
      }
      if (couponId) await tx.coupon.update({ where: { id: couponId }, data: { usedCount: { increment: 1 } } });
      if (group) {
        await tx.groupMember.upsert({
          where: { groupOrderId_userId: { groupOrderId: group.id, userId: customer.id } },
          create: { groupOrderId: group.id, userId: customer.id },
          update: {},
        });
      }

      const o = await tx.order.create({
        data: {
          orderNo: makeOrderNo(),
          userId: customer.id,
          createdById,
          referrerId,
          type: group ? OrderType.GROUP : OrderType.INDIVIDUAL,
          groupOrderId: group?.id,
          subtotal,
          discount,
          pointsUsed,
          deliveryFee,
          total,
          couponCode,
          paymentMethod: dto.paymentMethod,
          customerName: dto.customerName,
          phone: dto.phone,
          addressLine: dto.addressLine,
          pincode: dto.pincode,
          villageId: dto.villageId || group?.villageId || customer.villageId,
          notes: [DELIVERY_LABEL[deliveryMethod], dto.notes].filter(Boolean).join(' ') || null,
          items: {
            create: lines.map((l) => ({
              productId: l.product.id,
              name: l.product.name,
              unit: l.product.unit,
              qty: l.qty,
              mrp: l.product.mrp,
              price: l.price,
              total: l.total,
            })),
          },
          payments: { create: { method: dto.paymentMethod, amount: total } },
        },
      });
      await tx.stockMovement.createMany({
        data: lines.map((l) => ({ productId: l.product.id, type: StockMovementType.OUT, qty: l.qty, reason: 'Order', refId: o.id, userId: actor.id })),
      });
      // Save address on profile for next time
      if (!customer.addressLine || !customer.phone)
        await tx.user.update({ where: { id: customer.id }, data: { addressLine: customer.addressLine ?? dto.addressLine, phone: customer.phone ?? dto.phone, pincode: customer.pincode ?? dto.pincode } });
      return o;
    });

    await this.audit.log(actor.id, 'CREATE', 'Order', order.id, { orderNo: order.orderNo, total });
    return this.get(actor, order.id);
  }

  /** Which orders can this staff member see? */
  async scope(actor: AuthUser): Promise<Prisma.OrderWhereInput> {
    if ([Role.SUPER_ADMIN, Role.ACCOUNTS_MANAGER, Role.WAREHOUSE_MANAGER].includes(actor.role as never)) return {};
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.id } });
    switch (actor.role) {
      case Role.DISTRICT_MANAGER:
        return { village: { mandal: { districtId: me.districtId ?? '__none__' } } };
      case Role.MANDAL_COORDINATOR:
        return { village: { mandalId: me.mandalId ?? '__none__' } };
      case Role.VILLAGE_COORDINATOR:
        return { OR: [{ villageId: me.villageId ?? '__none__' }, { groupOrder: { coordinatorId: me.id } }] };
      case Role.SALES_ASSOCIATE:
        return { OR: [{ createdById: me.id }, { referrerId: me.id }] };
      case Role.DELIVERY_PARTNER:
        return { delivery: { partnerId: me.id } };
      default:
        return { userId: me.id };
    }
  }

  async list(actor: AuthUser, f: { status?: OrderStatus; paymentStatus?: PaymentStatus; q?: string; mine?: boolean }) {
    const and: Prisma.OrderWhereInput[] = [f.mine ? { userId: actor.id } : await this.scope(actor)];
    if (f.status) and.push({ status: f.status });
    if (f.paymentStatus) and.push({ paymentStatus: f.paymentStatus });
    if (f.q)
      and.push({
        OR: [
          { orderNo: { contains: f.q, mode: 'insensitive' } },
          { customerName: { contains: f.q, mode: 'insensitive' } },
          { phone: { contains: f.q } },
        ],
      });
    return this.prisma.order.findMany({
      where: { AND: and },
      include: { items: true, delivery: { include: { partner: { select: { name: true } } } }, village: true, payments: { orderBy: { createdAt: 'desc' }, take: 1 } },
      orderBy: { createdAt: 'desc' },
      take: 300,
    });
  }

  async get(actor: AuthUser, id: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId === actor.id || order.createdById === actor.id) return order;
    const visible = await this.prisma.order.count({ where: { AND: [{ id }, await this.scope(actor)] } });
    if (!visible) throw new NotFoundException('Order not found');
    return order;
  }

  async submitPayment(actor: AuthUser, id: string, utr: string) {
    const order = await this.get(actor, id);
    if (order.paymentMethod !== PaymentMethod.UPI) throw new BadRequestException('This is a Cash on Delivery order');
    if (order.paymentStatus === PaymentStatus.PAID) throw new BadRequestException('Payment already verified');
    if (order.status === OrderStatus.CANCELLED) throw new BadRequestException('Order is cancelled');
    const dup = await this.prisma.payment.findFirst({ where: { utr: utr.toUpperCase(), orderId: { not: id } } });
    if (dup) throw new BadRequestException('This UPI reference was already used for another order');
    await this.prisma.$transaction([
      this.prisma.payment.updateMany({ where: { orderId: id, status: { in: [PaymentStatus.PENDING, PaymentStatus.SUBMITTED, PaymentStatus.FAILED] } }, data: { utr: utr.toUpperCase(), status: PaymentStatus.SUBMITTED } }),
      this.prisma.order.update({ where: { id }, data: { paymentStatus: PaymentStatus.SUBMITTED } }),
    ]);
    await this.audit.log(actor.id, 'SUBMIT_PAYMENT', 'Order', id, { utr });
    return this.get(actor, id);
  }

  /** Accounts verifies the UPI reference against the bank statement */
  async verifyPayment(actor: AuthUser, id: string, approve: boolean, note?: string) {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id } });
    if (order.paymentStatus === PaymentStatus.PAID) throw new BadRequestException('Already verified');
    await this.prisma.$transaction(async (tx) => {
      await tx.payment.updateMany({
        where: { orderId: id, status: { in: [PaymentStatus.PENDING, PaymentStatus.SUBMITTED] } },
        data: { status: approve ? PaymentStatus.PAID : PaymentStatus.FAILED, verifiedById: actor.id, verifiedAt: new Date(), note },
      });
      await tx.order.update({
        where: { id },
        data: {
          paymentStatus: approve ? PaymentStatus.PAID : PaymentStatus.FAILED,
          ...(approve && order.status === OrderStatus.PENDING ? { status: OrderStatus.CONFIRMED } : {}),
        },
      });
      if (approve) await this.engine.processCompletedOrder(tx, id);
    });
    await this.audit.log(actor.id, approve ? 'VERIFY_PAYMENT' : 'REJECT_PAYMENT', 'Order', id, { note });
    return this.get(actor, id);
  }

  async updateStatus(actor: AuthUser, id: string, status: OrderStatus, note?: string) {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id } });
    if (!TRANSITIONS[order.status].includes(status))
      throw new BadRequestException(`Cannot change order from ${order.status} to ${status}`);
    if (status === OrderStatus.RETURNED) throw new BadRequestException('Use the returns screen to process returns');
    if (order.paymentMethod === PaymentMethod.UPI && order.paymentStatus !== PaymentStatus.PAID && [OrderStatus.PACKED, OrderStatus.OUT_FOR_DELIVERY, OrderStatus.DELIVERED].includes(status as never))
      throw new BadRequestException('Verify the UPI payment before dispatching this order');

    await this.prisma.$transaction(async (tx) => {
      if (status === OrderStatus.CANCELLED) {
        await this.restock(tx, order.id, actor.id, 'Order cancelled');
        await this.refundPoints(tx, order.id);
        await this.engine.reverseOrder(tx, order.id, 'Order cancelled');
        await tx.order.update({
          where: { id },
          data: { status, paymentStatus: order.paymentStatus === PaymentStatus.PAID ? PaymentStatus.REFUNDED : order.paymentStatus, notes: note ? `${order.notes ?? ''}\nCancelled: ${note}` : undefined },
        });
        return;
      }
      if (status === OrderStatus.DELIVERED) {
        await this.markDelivered(tx, order.id);
        return;
      }
      await tx.order.update({ where: { id }, data: { status } });
    });
    await this.audit.log(actor.id, `STATUS_${status}`, 'Order', id, { from: order.status, note });
    return this.get(actor, id);
  }

  /** Mark delivered: COD gets collected, delivery closed, commissions calculated */
  async markDelivered(tx: Tx, orderId: string) {
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    const now = new Date();
    const paymentStatus = order.paymentMethod === PaymentMethod.COD ? PaymentStatus.PAID : order.paymentStatus;
    if (order.paymentMethod === PaymentMethod.COD)
      await tx.payment.updateMany({ where: { orderId }, data: { status: PaymentStatus.PAID, verifiedAt: now, note: 'Cash collected on delivery' } });
    await tx.order.update({ where: { id: orderId }, data: { status: OrderStatus.DELIVERED, deliveredAt: now, paymentStatus } });
    await tx.delivery.updateMany({ where: { orderId }, data: { status: 'DELIVERED', deliveredAt: now } });
    await this.engine.processCompletedOrder(tx, orderId);
  }

  async cancelByCustomer(actor: AuthUser, id: string) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order || order.userId !== actor.id) throw new NotFoundException('Order not found');
    if (!([OrderStatus.PENDING, OrderStatus.CONFIRMED] as OrderStatus[]).includes(order.status))
      throw new BadRequestException('This order is already packed. Please raise a complaint instead.');
    await this.prisma.$transaction(async (tx) => {
      await this.restock(tx, id, actor.id, 'Cancelled by customer');
      await this.refundPoints(tx, id);
      await this.engine.reverseOrder(tx, id, 'Cancelled by customer');
      await tx.order.update({
        where: { id },
        data: { status: OrderStatus.CANCELLED, paymentStatus: order.paymentStatus === PaymentStatus.PAID ? PaymentStatus.REFUNDED : order.paymentStatus },
      });
    });
    await this.audit.log(actor.id, 'CANCEL', 'Order', id);
    return this.get(actor, id);
  }

  async restock(tx: Tx, orderId: string, userId: string, reason: string, type: StockMovementType = StockMovementType.IN) {
    const items = await tx.orderItem.findMany({ where: { orderId } });
    for (const i of items) {
      await tx.product.update({ where: { id: i.productId }, data: { stock: { increment: i.qty } } });
      await tx.stockMovement.create({ data: { productId: i.productId, type, qty: i.qty, reason, refId: orderId, userId } });
    }
  }

  async refundPoints(tx: Tx, orderId: string) {
    const o = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    if (o.pointsUsed > 0) await tx.user.update({ where: { id: o.userId }, data: { loyaltyPoints: { increment: o.pointsUsed } } });
  }

  isStaff(role: Role) {
    return STAFF_ROLES.includes(role);
  }
}
