import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { SUPER_ADMIN_EMAIL } from '../common/constants';
import { DEFAULT_CATEGORY_SLUGS, DEFAULT_PRODUCT_SKUS } from '../common/defaults';
import { AuthUser } from '../common/types';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Data clean-up for the super admin (e.g. wiping test data before launch).
 *
 * NEVER touched: default (seed) categories and products, commission rates, settings,
 * the super admin account, and the audit log (it records the clear itself).
 *
 * Scopes:
 *  - activity   orders, payments, invoices, deliveries, returns, complaints, commissions,
 *               service fees, payouts, group orders, credits (points), coupon usage
 *  - members    every login except the super admin, plus referral links (needs activity)
 *  - inventory  purchase orders, batches, stock movements, suppliers
 *  - catalog    products/categories/coupons the admin added (default ones are kept)
 *  - setup      delivery zones, pickup points, warehouses, districts/mandals/villages
 *
 * Excel exports read live data, so a cleared record also disappears from the Excel files.
 */
export const CLEAR_SCOPES = ['activity', 'members', 'inventory', 'catalog', 'setup'] as const;
export type ClearScope = (typeof CLEAR_SCOPES)[number];
export const CONFIRM_PHRASE = 'CLEAR DATA';

@Injectable()
export class MaintenanceService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  /** Users that are always kept: the hardcoded super admin and the person running the clear */
  private keepUsers(actor: AuthUser): Prisma.UserWhereInput {
    return { OR: [{ email: SUPER_ADMIN_EMAIL }, { id: actor.id }] };
  }
  private removableUsers(actor: AuthUser): Prisma.UserWhereInput {
    return { NOT: this.keepUsers(actor) };
  }
  private adminProducts: Prisma.ProductWhereInput = { sku: { notIn: DEFAULT_PRODUCT_SKUS } };
  private adminCategories: Prisma.CategoryWhereInput = { slug: { notIn: DEFAULT_CATEGORY_SLUGS } };

  /** What each scope would remove right now (preview) */
  async summary(actor: AuthUser) {
    const p = this.prisma;
    const [orders, payments, deliveries, returns, complaints, ledger, fees, payouts, groups, members, referrals, pos, batches, movements, suppliers, products, categories, coupons, zones, pickups, warehouses, villages, mandals, districts] =
      await Promise.all([
        p.order.count(), p.payment.count(), p.delivery.count(), p.return.count(), p.complaint.count(), p.commissionLedger.count(), p.serviceFee.count(), p.payout.count(), p.groupOrder.count(),
        p.user.count({ where: this.removableUsers(actor) }), p.referral.count(),
        p.purchaseOrder.count(), p.inventoryBatch.count(), p.stockMovement.count(), p.supplier.count(),
        p.product.count({ where: this.adminProducts }), p.category.count({ where: this.adminCategories }), p.coupon.count(),
        p.zone.count(), p.pickupPoint.count(), p.warehouse.count(), p.village.count(), p.mandal.count(), p.district.count(),
      ]);
    return {
      confirmPhrase: CONFIRM_PHRASE,
      kept: { defaultProducts: DEFAULT_PRODUCT_SKUS.length, defaultCategories: DEFAULT_CATEGORY_SLUGS.length, superAdmin: SUPER_ADMIN_EMAIL },
      scopes: {
        activity: { orders, payments, deliveries, returns, complaints, commissionEntries: ledger, serviceFees: fees, payouts, groupOrders: groups },
        members: { logins: members, referralLinks: referrals },
        inventory: { purchaseOrders: pos, batches, stockMovements: movements, suppliers },
        catalog: { products, categories, coupons },
        setup: { zones, pickupPoints: pickups, warehouses, villages, mandals, districts },
      },
    };
  }

  async clear(actor: AuthUser, scopesIn: string[], confirm: string) {
    if (actor.role !== Role.SUPER_ADMIN) throw new ForbiddenException('Only the super admin can clear data');
    if ((confirm ?? '').trim().toUpperCase() !== CONFIRM_PHRASE) throw new BadRequestException(`Type "${CONFIRM_PHRASE}" to confirm`);
    const scopes = new Set(scopesIn.filter((s): s is ClearScope => (CLEAR_SCOPES as readonly string[]).includes(s)));
    if (!scopes.size) throw new BadRequestException('Choose what to clear');
    // logins own orders, commissions and payouts → removing members always removes their activity too
    if (scopes.has('members')) scopes.add('activity');

    const p = this.prisma;
    const ops: [string, Prisma.PrismaPromise<{ count: number }>][] = [];
    const add = (label: string, op: Prisma.PrismaPromise<{ count: number }>) => ops.push([label, op]);

    if (scopes.has('activity')) {
      add('deliveries', p.delivery.deleteMany());
      add('payments', p.payment.deleteMany());
      add('returns', p.return.deleteMany());
      add('complaints', p.complaint.deleteMany());
      add('commissionEntries', p.commissionLedger.deleteMany());
      add('serviceFees', p.serviceFee.deleteMany());
      add('payouts', p.payout.deleteMany());
      add('groupMembers', p.groupMember.deleteMany());
      add('orders', p.order.deleteMany()); // order items cascade
      add('groupOrders', p.groupOrder.deleteMany());
      add('creditsReset', p.user.updateMany({ where: { loyaltyPoints: { not: 0 } }, data: { loyaltyPoints: 0 } }));
      add('couponUsageReset', p.coupon.updateMany({ where: { usedCount: { not: 0 } }, data: { usedCount: 0 } }));
    }

    if (scopes.has('inventory')) {
      add('stockMovements', p.stockMovement.deleteMany());
      add('batches', p.inventoryBatch.deleteMany());
      add('purchaseOrders', p.purchaseOrder.deleteMany()); // PO items cascade
      add('suppliers', p.supplier.deleteMany());
    }

    if (scopes.has('members')) {
      const gone = this.removableUsers(actor);
      add('referralLinks', p.referral.deleteMany({ where: { OR: [{ referrer: gone }, { referredUser: gone }] } }));
      add('referrerUnlinked', p.user.updateMany({ where: { referredBy: gone }, data: { referredById: null } }));
      add('stockMovementsUnlinked', p.stockMovement.updateMany({ where: { user: gone }, data: { userId: null } }));
      add('auditLogsUnlinked', p.auditLog.updateMany({ where: { user: gone }, data: { userId: null } }));
      add('logins', p.user.deleteMany({ where: gone })); // linked identities + zone links cascade
    }

    if (scopes.has('catalog')) {
      // admin-added products still referenced by kept orders / stock records are switched off instead of deleted
      const used: Prisma.ProductWhereInput = { OR: [{ orderItems: { some: {} } }, { purchaseOrderItems: { some: {} } }, { batches: { some: {} } }, { stockMovements: { some: {} } }] };
      add('productsDisabled', p.product.updateMany({ where: { AND: [this.adminProducts, used] }, data: { isActive: false } }));
      add('products', p.product.deleteMany({ where: { AND: [this.adminProducts, { NOT: used }] } }));
      add('categories', p.category.deleteMany({ where: { AND: [this.adminCategories, { products: { none: {} } }] } }));
      add('coupons', p.coupon.deleteMany());
    }

    if (scopes.has('setup')) {
      add('ordersUnlinked', p.order.updateMany({ data: { zoneId: null, pickupPointId: null, warehouseId: null, villageId: null } }));
      add('groupsUnlinked', p.groupOrder.updateMany({ data: { villageId: null } }));
      add('usersUnlinked', p.user.updateMany({ data: { districtId: null, mandalId: null, villageId: null, warehouseId: null } }));
      add('pickupPoints', p.pickupPoint.deleteMany());
      add('zones', p.zone.deleteMany());
      add('warehouses', p.warehouse.deleteMany());
      add('villages', p.village.deleteMany());
      add('mandals', p.mandal.deleteMany());
      add('districts', p.district.deleteMany());
    }

    // one database transaction: either everything is cleared or nothing is
    const results = await p.$transaction(ops.map(([, op]) => op));
    const removed = Object.fromEntries(ops.map(([label], i) => [label, results[i].count]));
    await this.audit.log(actor.id, 'DATA_CLEARED', 'System', undefined, { scopes: [...scopes], removed });
    return { scopes: [...scopes], removed };
  }
}
