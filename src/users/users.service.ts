import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthService, USER_PUBLIC_SELECT } from '../auth/auth.service';
import { SUPER_ADMIN_EMAIL } from '../common/constants';
import { AuthUser } from '../common/types';
import { PrismaService } from '../prisma/prisma.service';
import { AdminUpdateUserDto, RegisterCustomerDto } from './users.dto';
import { pageArgs, paged } from '../common/paging';

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService, private audit: AuditService, private auth: AuthService) {}

  /** Users visible to the actor – admins see everyone, regional roles see their region */
  async regionWhere(actor: AuthUser): Promise<Prisma.UserWhereInput> {
    if (actor.role === Role.SUPER_ADMIN || actor.role === Role.ACCOUNTS_MANAGER) return {};
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.id } });
    if (actor.role === Role.DISTRICT_MANAGER && me.districtId) return { districtId: me.districtId };
    if (actor.role === Role.MANDAL_COORDINATOR && me.mandalId) return { mandalId: me.mandalId };
    if (actor.role === Role.VILLAGE_COORDINATOR && me.villageId) return { villageId: me.villageId };
    // sales associates see the customers they referred
    return { referredById: actor.id };
  }

  async list(actor: AuthUser, q?: string, role?: Role, page?: string, pageSize?: string) {
    const where: Prisma.UserWhereInput = { AND: [await this.regionWhere(actor)] };
    if (role) (where.AND as Prisma.UserWhereInput[]).push({ role });
    if (q)
      (where.AND as Prisma.UserWhereInput[]).push({
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { email: { contains: q, mode: 'insensitive' } },
          { phone: { contains: q } },
          { referralCode: { equals: q.toUpperCase() } },
        ],
      });
    return paged(pageArgs(page, pageSize), () => this.prisma.user.count({ where }), (w) => this.prisma.user.findMany({
      where,
      ...w,
      select: {
        ...USER_PUBLIC_SELECT,
        warehouseId: true,
        warehouse: { select: { id: true, name: true, code: true } },
        deliveryZones: { select: { id: true, name: true, color: true } },
        _count: { select: { orders: true, referrals: true } },
      },
      orderBy: { createdAt: 'desc' },
    }), 500);
  }

  async adminUpdate(actor: AuthUser, id: string, dto: AdminUpdateUserDto) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('User not found');
    if (user.email === SUPER_ADMIN_EMAIL && (dto.role && dto.role !== Role.SUPER_ADMIN || dto.isActive === false))
      throw new ForbiddenException('The main admin account cannot be changed');
    const { zoneIds, ...rest } = dto;
    const data: Prisma.UserUncheckedUpdateInput = { ...rest } as Prisma.UserUncheckedUpdateInput;
    if (dto.warehouseId === '') data.warehouseId = null;
    if (dto.warehouseId && !(await this.prisma.warehouse.findUnique({ where: { id: dto.warehouseId } }))) throw new BadRequestException('Warehouse not found');
    if (zoneIds) {
      const found = await this.prisma.zone.count({ where: { id: { in: zoneIds } } });
      if (found !== new Set(zoneIds).size) throw new BadRequestException('Unknown delivery zone');
      (data as Prisma.UserUpdateInput).deliveryZones = { set: zoneIds.map((id) => ({ id })) };
    }
    // keep the region hierarchy consistent
    if (dto.villageId) {
      const v = await this.prisma.village.findUnique({ where: { id: dto.villageId }, include: { mandal: true } });
      if (!v) throw new BadRequestException('Village not found');
      data.mandalId = v.mandalId;
      data.districtId = v.mandal.districtId;
    } else if (dto.mandalId) {
      const m = await this.prisma.mandal.findUnique({ where: { id: dto.mandalId } });
      if (!m) throw new BadRequestException('Mandal not found');
      data.districtId = m.districtId;
    }
    const updated = await this.prisma.user.update({ where: { id }, data, select: USER_PUBLIC_SELECT });
    await this.audit.log(actor.id, 'UPDATE', 'User', id, dto);
    return updated;
  }

  async registerCustomer(actor: AuthUser, dto: RegisterCustomerDto) {
    const email = dto.email.toLowerCase();
    if (await this.prisma.user.findUnique({ where: { email } })) throw new ConflictException('This email is already registered');
    let region: Prisma.UserUncheckedCreateInput = {} as never;
    if (dto.villageId) {
      const v = await this.prisma.village.findUnique({ where: { id: dto.villageId }, include: { mandal: true } });
      if (!v) throw new BadRequestException('Village not found');
      region = { villageId: v.id, mandalId: v.mandalId, districtId: v.mandal.districtId } as never;
    }
    const user = await this.prisma.user.create({
      data: {
        ...region,
        email,
        name: dto.name,
        phone: dto.phone,
        addressLine: dto.addressLine,
        pincode: dto.pincode,
        role: Role.CUSTOMER,
        referralCode: await this.auth.uniqueReferralCode(),
        referredById: actor.id,
        referralReceived: { create: { referrerId: actor.id } },
      },
      select: USER_PUBLIC_SELECT,
    });
    await this.audit.log(actor.id, 'REGISTER_CUSTOMER', 'User', user.id, { email });
    return user;
  }

  /** Public lookup used for referral QR landing page */
  async byReferralCode(code: string) {
    const u = await this.prisma.user.findUnique({
      where: { referralCode: code.toUpperCase() },
      select: { name: true, referralCode: true, role: true, isActive: true },
    });
    if (!u || !u.isActive) throw new NotFoundException('Referral code not found');
    return { name: u.name, referralCode: u.referralCode, role: u.role };
  }

  async community(userId: string) {
    const me = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        referredBy: { select: { name: true, referralCode: true, village: { select: { name: true } } } },
        referrals: {
          where: { isActive: true },
          select: { id: true, name: true, createdAt: true, village: { select: { name: true } }, _count: { select: { orders: true } } },
          orderBy: { createdAt: 'desc' },
          take: 500,
        },
      },
    });
    const members = me.referrals.map((r) => ({
      id: r.id,
      name: r.name,
      village: r.village?.name ?? null,
      joinedAt: r.createdAt,
      hasOrdered: r._count.orders > 0,
    }));
    return {
      referredBy: me.referredBy ? { name: me.referredBy.name, referralCode: me.referredBy.referralCode, village: me.referredBy.village?.name ?? null } : null,
      total: members.length,
      ordered: members.filter((m) => m.hasOrdered).length,
      members,
    };
  }
}
