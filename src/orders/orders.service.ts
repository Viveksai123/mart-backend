import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  DeliveryMethod, GroupOrderStatus, OrderStatus, OrderType, PaymentMethod, PaymentStatus, Prisma, Role, StockMovementType,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { CommissionEngine } from '../commissions/commission-engine.service';
import { STAFF_ROLES } from '../common/constants';
import { AuthUser } from '../common/types';
import { makeOrderNo, round2, toNum } from '../common/utils';
import { CouponsService } from '../coupons/coupons.service';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { isOrderWindowOpen } from '../common/order-window';
import { ZonesService } from '../zones/zones.service';
import { InvoiceService } from './invoice.service';
import { CreateOrderDto } from './orders.dto';
import { pageArgs, paged } from '../common/paging';

type Tx = Prisma.TransactionClient;

const MAX_PROOF_BYTES = 3 * 1024 * 1024;
/** Accepts a data URL (JPEG / PNG / WebP) and checks the real file signature, not just the label */
export function parseProof(dataUrl: string): { mime: string; data: Uint8Array<ArrayBuffer> } {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl ?? '');
  if (!m) throw new BadRequestException('The payment screenshot must be a JPG, PNG or WebP image');
  const data = Buffer.from(m[2], 'base64');
  if (!data.length) throw new BadRequestException('The payment screenshot is empty');
  if (data.length > MAX_PROOF_BYTES) throw new BadRequestException('The payment screenshot is too large (max 3 MB)');
  const sig = data.subarray(0, 12);
  const ok = m[1] === 'image/jpeg' ? sig[0] === 0xff && sig[1] === 0xd8
    : m[1] === 'image/png' ? sig.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    : sig.subarray(0, 4).toString() === 'RIFF' && sig.subarray(8, 12).toString() === 'WEBP';
  if (!ok) throw new BadRequestException('The payment screenshot is not a valid image');
  return { mime: m[1], data: new Uint8Array(data) };
}

export const ORDER_INCLUDE = {
  items: true,
  payments: { orderBy: { createdAt: 'desc' }, include: { _count: { select: { proofs: true } } } },
  delivery: { include: { partner: { select: { id: true, name: true, phone: true } } } },
  user: { select: { id: true, name: true, email: true, phone: true } },
  createdBy: { select: { id: true, name: true, referralCode: true } },
  referrer: { select: { id: true, name: true, referralCode: true } },
  village: { include: { mandal: { include: { district: true } } } },
  groupOrder: { select: { id: true, name: true, code: true } },
  returns: true,
  zone: { select: { id: true, name: true } },
  warehouse: { select: { id: true, name: true, code: true } },
  pickupPoint: { select: { id: true, name: true, type: true, address: true, latitude: true, longitude: true, phone: true, hours: true } },
} satisfies Prisma.OrderInclude;

/** Allowed status transitions for staff */
const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  // a payment request becomes an order only through verifyPayment (approve); staff can only close it
  PAYMENT_REVIEW: [OrderStatus.CANCELLED],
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
    private zones: ZonesService,
    private invoices: InvoiceService,
    private auth: AuthService,
  ) {}

  /** Validate the cart and work out the exact amount, without creating anything */
  async quote(actor: AuthUser, dto: CreateOrderDto) {
    const p = await this.prepare(actor, dto);
    return { subtotal: p.subtotal, discount: p.discount, deliveryFee: p.deliveryFee, total: p.total, pointsUsed: p.pointsUsed, ref: makeOrderNo() };
  }

  /**
   * Pay-first flow: for UPI the customer pays the quoted amount, then sends the UTR + screenshot.
   * That creates a PAYMENT REQUEST (status PAYMENT_REVIEW), not an order. It becomes an order
   * (CONFIRMED) only when accounts approves the payment in verifyPayment().
   */
  async create(actor: AuthUser, dto: CreateOrderDto) {
    const isUpi = dto.paymentMethod === PaymentMethod.UPI;
    let proof: { mime: string; data: Uint8Array<ArrayBuffer> } | null = null;
    let utr: string | null = null;
    if (isUpi) {
      if (!dto.utr || !dto.screenshot) throw new BadRequestException('Pay first, then send the UTR number and the payment screenshot');
      utr = dto.utr.trim().toUpperCase();
      if (await this.prisma.payment.findFirst({ where: { utr } })) throw new BadRequestException('This UPI reference was already used for another order');
      proof = parseProof(dto.screenshot);
    }
    const { customer, createdById, referrerId, group, lines, subtotal, couponCode, couponId, pointsUsed, discount, deliveryFee, total, deliveryMethod, pickupPointId, service, warehouseId } =
      await this.prepare(actor, dto);
    // Use the reference shown on the payment screen (customer typed it as the UPI note) if still free
    const orderNo = dto.ref && !(await this.prisma.order.findUnique({ where: { orderNo: dto.ref } })) ? dto.ref : makeOrderNo();
    const paidNote = isUpi && dto.paidAmount !== undefined && Math.abs(dto.paidAmount - total) > 0.5
      ? `Customer says they paid ${dto.paidAmount.toFixed(2)} but the order total is ${total.toFixed(2)} – check the amount`
      : null;
    return this.persist(actor, dto, { customer, createdById, referrerId, group, lines, subtotal, couponCode, couponId, pointsUsed, discount, deliveryFee, total, deliveryMethod, pickupPointId, service, warehouseId, orderNo, utr, proof, paidNote });
  }

  private async prepare(actor: AuthUser, dto: CreateOrderDto) {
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
    const deliveryMethod: DeliveryMethod = dto.deliveryMethod ?? DeliveryMethod.DOORSTEP;
    let warehouseId: string | null = null;
    if (deliveryMethod === DeliveryMethod.COLLECTION && cfg.collection_enabled !== 'true') throw new BadRequestException('Collection point pickup is not available');
    if (deliveryMethod === DeliveryMethod.SHOP_PICKUP && cfg.shop_pickup_enabled !== 'true') throw new BadRequestException('Shop pickup is not available');

    // Location is mandatory; check the service zone / pickup point on the server (the UI is not trusted)
    const service = await this.zones.check(dto.latitude, dto.longitude);
    let pickupPointId: string | null = null;
    if (service.status === 'not_serviceable')
      throw new BadRequestException(service.reason === 'no_zones'
        ? 'Delivery zones are not set up yet. Please try again later.'
        : 'Sorry, we deliver only inside our delivery zones. This location is outside them.');
    if (service.status === 'serviceable' && !service.methods.includes(deliveryMethod))
      throw new BadRequestException('This delivery option is not available at your location. Please choose another one.');
    if (deliveryMethod !== DeliveryMethod.DOORSTEP) {
      const options = deliveryMethod === DeliveryMethod.COLLECTION ? service.collectionPoints : service.shops;
      if (service.status === 'serviceable' || dto.pickupPointId) {
        const chosen = options.find((p) => p.id === dto.pickupPointId);
        if (!chosen) throw new BadRequestException('Please choose a pickup point near you.');
        pickupPointId = chosen.id;
      }
    }
    // Route the order to the warehouse that serves the customer's zone (or the pickup point's zone)
    const zoneForWarehouse = service.zone?.id
      ?? (pickupPointId ? (await this.prisma.pickupPoint.findUnique({ where: { id: pickupPointId }, select: { zoneId: true } }))?.zoneId : null);
    if (zoneForWarehouse)
      warehouseId = (await this.prisma.zone.findUnique({ where: { id: zoneForWarehouse }, select: { warehouseId: true } }))?.warehouseId ?? null;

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
    return { customer, createdById, referrerId, group, lines, subtotal, couponCode, couponId, pointsUsed, discount, deliveryFee, total, deliveryMethod, pickupPointId, service, warehouseId };
  }

  private async persist(
    actor: AuthUser,
    dto: CreateOrderDto,
    c: Awaited<ReturnType<OrdersService['prepare']>> & { orderNo: string; utr: string | null; proof: { mime: string; data: Uint8Array<ArrayBuffer> } | null; paidNote: string | null },
  ) {
    const { customer, createdById, referrerId, group, lines, subtotal, couponCode, couponId, pointsUsed, discount, deliveryFee, total, deliveryMethod, pickupPointId, service, warehouseId } = c;
    const isUpi = dto.paymentMethod === PaymentMethod.UPI;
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
          orderNo: c.orderNo,
          status: isUpi ? OrderStatus.PAYMENT_REVIEW : OrderStatus.PENDING,
          paymentStatus: isUpi ? PaymentStatus.SUBMITTED : PaymentStatus.PENDING,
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
          notes: dto.notes || null,
          deliveryMethod,
          pickupPointId,
          zoneId: service.zone?.id ?? null,
          warehouseId,
          latitude: dto.latitude,
          longitude: dto.longitude,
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
          payments: {
            create: {
              method: dto.paymentMethod,
              amount: total,
              ...(isUpi ? { utr: c.utr, status: PaymentStatus.SUBMITTED, note: c.paidNote } : {}),
              ...(c.proof ? { proofs: { create: { mime: c.proof.mime, size: c.proof.data.length, data: c.proof.data } } } : {}),
            },
          },
        },
      });
      await tx.stockMovement.createMany({
        data: lines.map((l) => ({ productId: l.product.id, type: StockMovementType.OUT, qty: l.qty, reason: 'Order', refId: o.id, userId: actor.id })),
      });
      // Save address on profile for next time
      if (!customer.addressLine || !customer.phone || customer.latitude === null)
        await tx.user.update({
          where: { id: customer.id },
          data: {
            addressLine: customer.addressLine ?? dto.addressLine, phone: customer.phone ?? dto.phone, pincode: customer.pincode ?? dto.pincode,
            latitude: customer.latitude ?? dto.latitude, longitude: customer.longitude ?? dto.longitude,
          },
        });
      return o;
    });

    await this.audit.log(actor.id, 'CREATE', 'Order', order.id, { orderNo: order.orderNo, total });
    // First order: remember the mobile number as an (unverified) phone identity for future phone login
    if (!createdById && !(await this.prisma.authIdentity.count({ where: { userId: customer.id, provider: 'PHONE' } })))
      await this.auth.linkPhone(customer.id, dto.phone).catch(() => undefined);
    void this.invoices.sendOrderReceived(order.id);
    return this.get(actor, order.id);
  }

  /** Latest payment screenshot – only the customer, accounts and the super admin may see it */
  async proof(actor: AuthUser, id: string) {
    const order = await this.get(actor, id);
    const own = order.userId === actor.id || order.createdById === actor.id;
    if (!own && !([Role.SUPER_ADMIN, Role.ACCOUNTS_MANAGER] as Role[]).includes(actor.role)) throw new ForbiddenException('Not allowed to view payment proofs');
    const proof = await this.prisma.paymentProof.findFirst({ where: { payment: { orderId: id } }, orderBy: { createdAt: 'desc' } });
    if (!proof) throw new NotFoundException('No screenshot uploaded');
    return proof;
  }

  /** Which orders can this staff member see? */
  async scope(actor: AuthUser): Promise<Prisma.OrderWhereInput> {
    if ([Role.SUPER_ADMIN, Role.ACCOUNTS_MANAGER].includes(actor.role as never)) return {};
    if (actor.role === Role.WAREHOUSE_MANAGER) {
      // A manager linked to a warehouse sees only that warehouse's orders; unlinked = head office (all)
      const me = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.id }, select: { warehouseId: true } });
      return me.warehouseId ? { warehouseId: me.warehouseId } : {};
    }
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

  async list(actor: AuthUser, f: { status?: OrderStatus; paymentStatus?: PaymentStatus; q?: string; mine?: boolean; warehouseId?: string; page?: string; pageSize?: string }) {
    const and: Prisma.OrderWhereInput[] = [f.mine ? { userId: actor.id } : await this.scope(actor)];
    if (f.status) and.push({ status: f.status });
    else if (!f.mine && !f.paymentStatus) and.push({ status: { not: OrderStatus.PAYMENT_REVIEW } });
    if (f.paymentStatus) and.push({ paymentStatus: f.paymentStatus });
    if (f.warehouseId) and.push({ warehouseId: f.warehouseId === 'none' ? null : f.warehouseId });
    if (f.q)
      and.push({
        OR: [
          { orderNo: { contains: f.q, mode: 'insensitive' } },
          { customerName: { contains: f.q, mode: 'insensitive' } },
          { phone: { contains: f.q } },
          { user: { email: { contains: f.q, mode: 'insensitive' } } },
          { invoiceNo: { contains: f.q, mode: 'insensitive' } },
          { payments: { some: { utr: { contains: f.q.toUpperCase() } } } },
        ],
      });
    const where: Prisma.OrderWhereInput = { AND: and };
    return paged(pageArgs(f.page, f.pageSize), () => this.prisma.order.count({ where }), (w) => this.prisma.order.findMany({
      where,
      ...w,
      include: {
        items: true, delivery: { include: { partner: { select: { name: true } } } }, village: true, payments: { orderBy: { createdAt: 'desc' }, take: 1, include: { _count: { select: { proofs: true } } } },
        user: { select: { id: true, name: true, email: true } },
        zone: { select: { id: true, name: true } },
        pickupPoint: { select: { id: true, name: true, type: true } },
        warehouse: { select: { id: true, name: true, code: true } },
      },
      orderBy: { createdAt: 'desc' },
    }), 300);
  }

  async get(actor: AuthUser, id: string) {
    const order = await this.prisma.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
    if (!order) throw new NotFoundException('Order not found');
    if (order.userId === actor.id || order.createdById === actor.id) return order;
    const visible = await this.prisma.order.count({ where: { AND: [{ id }, await this.scope(actor)] } });
    if (!visible) throw new NotFoundException('Order not found');
    return order;
  }

  /** Re-send UTR + screenshot (e.g. after accounts rejected the first one) */
  async submitPayment(actor: AuthUser, id: string, utr: string, screenshot: string) {
    const order = await this.get(actor, id);
    if (order.userId !== actor.id && order.createdById !== actor.id) throw new ForbiddenException('Only the customer can send the payment details');
    if (order.paymentMethod !== PaymentMethod.UPI) throw new BadRequestException('This is a Cash on Delivery order');
    if (order.paymentStatus === PaymentStatus.PAID) throw new BadRequestException('Payment already verified');
    if (order.status === OrderStatus.CANCELLED) throw new BadRequestException('Order is cancelled');
    const dup = await this.prisma.payment.findFirst({ where: { utr: utr.toUpperCase(), orderId: { not: id } } });
    if (dup) throw new BadRequestException('This UPI reference was already used for another order');
    const proof = parseProof(screenshot);
    const payment = order.payments[0];
    if (!payment) throw new BadRequestException('No payment found for this order');
    await this.prisma.$transaction([
      this.prisma.payment.update({
        where: { id: payment.id },
        data: { utr: utr.toUpperCase(), status: PaymentStatus.SUBMITTED, note: null, proofs: { create: { mime: proof.mime, size: proof.data.length, data: proof.data } } },
      }),
      this.prisma.order.update({
        where: { id },
        data: { paymentStatus: PaymentStatus.SUBMITTED, ...(order.status === OrderStatus.PENDING ? { status: OrderStatus.PAYMENT_REVIEW } : {}) },
      }),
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
          // approving the payment is what turns the request into a real order
          ...(approve && ([OrderStatus.PAYMENT_REVIEW, OrderStatus.PENDING] as OrderStatus[]).includes(order.status) ? { status: OrderStatus.CONFIRMED } : {}),
        },
      });
      if (approve) await this.engine.processCompletedOrder(tx, id);
    });
    await this.audit.log(actor.id, approve ? 'VERIFY_PAYMENT' : 'REJECT_PAYMENT', 'Order', id, { note });
    // Invoice is issued once the payment is verified
    const invoice = approve ? await this.invoices.issueAndSend(id) : null;
    return { ...(await this.get(actor, id)), invoice };
  }

  async updateStatus(actor: AuthUser, id: string, status: OrderStatus, note?: string) {
    await this.get(actor, id); // visibility (warehouse managers: own warehouse only)
    if (status === OrderStatus.DELIVERED && actor.role !== Role.SUPER_ADMIN)
      throw new ForbiddenException('Only the admin can mark an order as delivered');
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
    // Cash-on-delivery orders get their invoice when delivered (UPI orders already got it at verification)
    if (status === OrderStatus.DELIVERED && order.paymentMethod === PaymentMethod.COD) await this.invoices.issueAndSend(id);
    return this.get(actor, id);
  }

  /** Admin: (re)send the invoice email – only for paid orders */
  async resendInvoice(actor: AuthUser, id: string) {
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id } });
    if (order.paymentStatus !== PaymentStatus.PAID) throw new BadRequestException('The invoice is issued after the payment is verified');
    const r = await this.invoices.issueAndSend(id);
    await this.audit.log(actor.id, 'SEND_INVOICE', 'Order', id, { sent: r.sent, to: r.to, reason: r.reason });
    return r;
  }

  /**
   * Admin adds an extra item (e.g. the customer phoned for more). Allowed only before payment is
   * submitted/verified and before packing, so the customer always pays the final, correct total.
   */
  async addItem(actor: AuthUser, id: string, productId: string, qty: number, note?: string) {
    await this.get(actor, id);
    const order = await this.prisma.order.findUnique({ where: { id }, include: { items: true } });
    if (!order) throw new NotFoundException('Order not found');
    if (!([OrderStatus.PENDING, OrderStatus.CONFIRMED] as OrderStatus[]).includes(order.status))
      throw new BadRequestException('Items can only be added before the order is packed');
    if (!([PaymentStatus.PENDING, PaymentStatus.FAILED] as PaymentStatus[]).includes(order.paymentStatus))
      throw new BadRequestException(order.paymentStatus === PaymentStatus.SUBMITTED
        ? 'The customer already submitted a payment for the old total. Reject or verify it first.'
        : 'This order is already paid. Create a new order for the extra item.');
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product || !product.isActive) throw new BadRequestException('Product not available');
    const price = order.groupOrderId && product.groupPrice ? toNum(product.groupPrice) : toNum(product.price);

    await this.prisma.$transaction(async (tx) => {
      const res = await tx.product.updateMany({ where: { id: product.id, stock: { gte: qty } }, data: { stock: { decrement: qty } } });
      if (res.count === 0) throw new BadRequestException(`Only ${product.stock} left for ${product.name}`);
      const existing = order.items.find((i) => i.productId === product.id && toNum(i.price) === price);
      if (existing) {
        const newQty = existing.qty + qty;
        await tx.orderItem.update({ where: { id: existing.id }, data: { qty: newQty, total: round2(newQty * price) } });
      } else {
        await tx.orderItem.create({ data: { orderId: id, productId: product.id, name: product.name, unit: product.unit, qty, mrp: product.mrp, price, total: round2(qty * price) } });
      }
      await tx.stockMovement.create({ data: { productId: product.id, type: StockMovementType.OUT, qty, reason: 'Extra item added by admin', refId: id, userId: actor.id } });

      // Recalculate totals with the same delivery rules as checkout
      const items = await tx.orderItem.findMany({ where: { orderId: id } });
      const subtotal = round2(items.reduce((s, i) => s + toNum(i.total), 0));
      const discount = toNum(order.discount);
      const cfg = await this.settings.getAll();
      const deliveryFee = order.groupOrderId ? 0
        : order.deliveryMethod !== DeliveryMethod.DOORSTEP ? Number(cfg.pickup_fee || 0)
        : subtotal - discount >= Number(cfg.free_delivery_above) ? 0 : Number(cfg.delivery_fee);
      const total = round2(subtotal - discount + deliveryFee);
      await tx.order.update({
        where: { id },
        data: { subtotal, deliveryFee, total, notes: [order.notes, `Admin added ${qty} × ${product.name}${note ? ` (${note})` : ''}`].filter(Boolean).join('\n') },
      });
      await tx.payment.updateMany({ where: { orderId: id, status: { in: [PaymentStatus.PENDING, PaymentStatus.FAILED] } }, data: { amount: total } });
    });
    await this.audit.log(actor.id, 'ADD_ITEM', 'Order', id, { productId, qty, note });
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
    // money already sent and being checked → accounts must decide (and refund if needed)
    if (order.status === OrderStatus.PAYMENT_REVIEW && order.paymentStatus === PaymentStatus.SUBMITTED)
      throw new BadRequestException('Your payment is being checked. Please raise a complaint if you want to cancel, so we can refund you.');
    if (!([OrderStatus.PAYMENT_REVIEW, OrderStatus.PENDING, OrderStatus.CONFIRMED] as OrderStatus[]).includes(order.status))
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
