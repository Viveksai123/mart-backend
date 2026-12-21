import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Role } from '@prisma/client';
import { OAuth2Client } from 'google-auth-library';
import { AuditService } from '../audit/audit.service';
import { SUPER_ADMIN_EMAIL } from '../common/constants';
import { randomCode } from '../common/utils';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateProfileDto } from './auth.dto';

export const USER_PUBLIC_SELECT = {
  id: true,
  email: true,
  name: true,
  phone: true,
  avatarUrl: true,
  role: true,
  referralCode: true,
  loyaltyPoints: true,
  monthlyTarget: true,
  addressLine: true,
  pincode: true,
  preferredLang: true,
  districtId: true,
  mandalId: true,
  villageId: true,
  isActive: true,
  createdAt: true,
  district: { select: { id: true, name: true } },
  mandal: { select: { id: true, name: true } },
  village: { select: { id: true, name: true } },
} as const;

@Injectable()
export class AuthService {
  private google = new OAuth2Client();

  constructor(private prisma: PrismaService, private jwt: JwtService, private audit: AuditService) {}

  async uniqueReferralCode(): Promise<string> {
    for (let i = 0; i < 10; i++) {
      const code = `FM${randomCode(6)}`;
      const exists = await this.prisma.user.findUnique({ where: { referralCode: code } });
      if (!exists) return code;
    }
    throw new Error('Could not generate referral code');
  }

  async googleLogin(credential: string, referralCode?: string) {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    let payload;
    try {
      const ticket = await this.google.verifyIdToken({ idToken: credential, audience: clientId });
      payload = ticket.getPayload();
    } catch {
      throw new UnauthorizedException('Google sign-in failed. Please try again.');
    }
    if (!payload?.email || !payload.email_verified) throw new UnauthorizedException('Google email not verified');

    const email = payload.email.toLowerCase();
    const isAdmin = email === SUPER_ADMIN_EMAIL;
    let user = await this.prisma.user.findUnique({ where: { email } });

    if (!user) {
      let referrerId: string | undefined;
      if (referralCode) {
        const ref = await this.prisma.user.findUnique({ where: { referralCode: referralCode.trim().toUpperCase() } });
        if (ref && ref.isActive) referrerId = ref.id;
      }
      user = await this.prisma.user.create({
        data: {
          email,
          name: payload.name || email.split('@')[0],
          avatarUrl: payload.picture,
          role: isAdmin ? Role.SUPER_ADMIN : Role.CUSTOMER,
          referralCode: await this.uniqueReferralCode(),
          referredById: referrerId,
          ...(referrerId ? { referralReceived: { create: { referrerId } } } : {}),
        },
      });
      await this.audit.log(user.id, 'REGISTER', 'User', user.id, { via: 'google', referrerId });
    } else {
      if (!user.isActive) throw new UnauthorizedException('Your account is disabled. Contact support.');
      // Hardcoded admin email is always SUPER_ADMIN
      const updates: Record<string, unknown> = {};
      if (isAdmin && user.role !== Role.SUPER_ADMIN) updates.role = Role.SUPER_ADMIN;
      if (payload.picture && payload.picture !== user.avatarUrl) updates.avatarUrl = payload.picture;
      if (Object.keys(updates).length) user = await this.prisma.user.update({ where: { id: user.id }, data: updates });
    }

    await this.audit.log(user.id, 'LOGIN', 'User', user.id);
    const token = await this.jwt.signAsync({ sub: user.id, role: user.role });
    return { token, user: await this.me(user.id) };
  }

  me(userId: string) {
    return this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: USER_PUBLIC_SELECT });
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const data: Record<string, unknown> = { ...dto };
    if (dto.villageId) {
      const v = await this.prisma.village.findUnique({ where: { id: dto.villageId }, include: { mandal: true } });
      if (!v) throw new BadRequestException('Village not found');
      data.mandalId = v.mandalId;
      data.districtId = v.mandal.districtId;
    }
    await this.prisma.user.update({ where: { id: userId }, data });
    return this.me(userId);
  }
}
