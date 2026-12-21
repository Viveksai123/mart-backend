import { BadRequestException, Injectable } from '@nestjs/common';
import { DiscountType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { round2, toNum } from '../common/utils';

@Injectable()
export class CouponsService {
  constructor(private prisma: PrismaService) {}

  /** Returns discount amount for a subtotal, or throws with a friendly reason */
  async evaluate(code: string, subtotal: number) {
    const c = await this.prisma.coupon.findUnique({ where: { code: code.trim().toUpperCase() } });
    if (!c || !c.isActive) throw new BadRequestException('Invalid coupon code');
    if (c.expiresAt && c.expiresAt < new Date()) throw new BadRequestException('This coupon has expired');
    if (c.maxUses !== null && c.usedCount >= c.maxUses) throw new BadRequestException('This coupon is no longer available');
    if (subtotal < toNum(c.minOrder)) throw new BadRequestException(`Minimum order ₹${toNum(c.minOrder)} for this coupon`);
    let discount = c.discountType === DiscountType.PERCENT ? (subtotal * toNum(c.value)) / 100 : toNum(c.value);
    if (c.maxDiscount !== null) discount = Math.min(discount, toNum(c.maxDiscount));
    return { coupon: c, discount: round2(Math.min(discount, subtotal)) };
  }
}
