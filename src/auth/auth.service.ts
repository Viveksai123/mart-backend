import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { IdentityProvider, Role } from '@prisma/client';
import { OAuth2Client } from 'google-auth-library';
import { AuditService } from '../audit/audit.service';
import { SUPER_ADMIN_EMAIL } from '../common/constants';
import { randomCode } from '../common/utils';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateProfileDto } from './auth.dto';

/** Invite codes are case/space-insensitive: " fm7k3qx2 " -> "FM7K3QX2" */
export const normalizeCode = (code: string) => code.replace(/\s+/g, '').toUpperCase();

/** Indian mobile -> +91XXXXXXXXXX (the identifier future phone login will use) */
export function toE164(phone: string): string | null {
  const d = phone.replace(/\D/g, '').replace(/^(91|0)(?=[6-9]\d{9}$)/, '');
  return /^[6-9]\d{9}$/.test(d) ? `+91${d}` : null;
}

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
  phoneVerifiedAt: true,
  latitude: true,
  longitude: true,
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
    // Account linking: the Google account id is the stable key; fall back to the email for older accounts
    const googleIdentity = await this.prisma.authIdentity.findUnique({
      where: { provider_identifier: { provider: IdentityProvider.GOOGLE, identifier: payload.sub } },
      include: { user: true },
    });
    let user = googleIdentity?.user ?? (await this.prisma.user.findUnique({ where: { email } }));

    if (!user) {
      let referrerId: string | undefined;
      if (referralCode) {
        const ref = await this.prisma.user.findUnique({ where: { referralCode: normalizeCode(referralCode) } });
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

    await this.linkIdentity(user.id, IdentityProvider.GOOGLE, payload.sub, true);
    await this.linkIdentity(user.id, IdentityProvider.EMAIL, email, true);
    await this.audit.log(user.id, 'LOGIN', 'User', user.id);
    const token = await this.jwt.signAsync({ sub: user.id, role: user.role });
    return { token, user: await this.me(user.id) };
  }

  /** Attach a login identity to a user (idempotent). Throws if it belongs to someone else. */
  async linkIdentity(userId: string, provider: IdentityProvider, identifier: string, verified: boolean) {
    const existing = await this.prisma.authIdentity.findUnique({ where: { provider_identifier: { provider, identifier } } });
    if (existing && existing.userId !== userId) {
      if (provider === IdentityProvider.PHONE) throw new BadRequestException('This mobile number is already linked to another account. Please contact support.');
      throw new BadRequestException('This sign-in is already linked to another account.');
    }
    if (existing) {
      return this.prisma.authIdentity.update({
        where: { id: existing.id },
        data: { lastUsedAt: new Date(), ...(verified && !existing.verifiedAt ? { verifiedAt: new Date() } : {}) },
      });
    }
    return this.prisma.authIdentity.create({ data: { userId, provider, identifier, verifiedAt: verified ? new Date() : null, lastUsedAt: new Date() } });
  }

  /**
   * Link a mobile number. Today it is saved unverified (Google is the login);
   * when phone OTP login is added, the same identity is verified and becomes the primary sign-in.
   */
  async linkPhone(userId: string, phone: string) {
    const e164 = toE164(phone);
    if (!e164) throw new BadRequestException('Enter a valid 10-digit mobile number');
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { identities: true } });
    // replace an older unverified number
    const old = user.identities.find((i) => i.provider === IdentityProvider.PHONE && i.identifier !== e164);
    if (old?.verifiedAt) throw new BadRequestException('Your verified mobile number cannot be changed here. Please contact support.');
    await this.linkIdentity(userId, IdentityProvider.PHONE, e164, false);
    if (old) await this.prisma.authIdentity.delete({ where: { id: old.id } });
    await this.prisma.user.update({ where: { id: userId }, data: { phone: e164.slice(3), phoneVerifiedAt: null } });
    return this.identities(userId);
  }

  async identities(userId: string) {
    const rows = await this.prisma.authIdentity.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => ({ provider: r.provider, identifier: r.provider === IdentityProvider.GOOGLE ? 'Google account' : r.identifier, verified: !!r.verifiedAt, lastUsedAt: r.lastUsedAt }));
  }

  /**
   * Add who invited me, for people who signed up without the invite link.
   * Allowed once, within 30 days of joining, never yourself or someone in your own community.
   */
  async setReferrer(userId: string, code: string) {
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (me.referredById) throw new BadRequestException('Your referrer is already saved');
    if (Date.now() - me.createdAt.getTime() > 30 * 24 * 3600 * 1000) throw new BadRequestException('Invite codes can only be added within 30 days of joining');
    const ref = await this.prisma.user.findUnique({ where: { referralCode: normalizeCode(code) } });
    if (!ref || !ref.isActive) throw new BadRequestException('Invite code not found');
    if (ref.id === me.id) throw new BadRequestException('You cannot use your own invite code');
    // no loops: the referrer must not be someone I (directly or indirectly) invited
    let cur: string | null = ref.referredById;
    for (let i = 0; cur && i < 50; i++) {
      if (cur === me.id) throw new BadRequestException('This person joined through you, so they cannot be your referrer');
      cur = (await this.prisma.user.findUnique({ where: { id: cur }, select: { referredById: true } }))?.referredById ?? null;
    }
    await this.prisma.user.update({ where: { id: me.id }, data: { referredById: ref.id, referralReceived: { create: { referrerId: ref.id } } } });
    await this.audit.log(me.id, 'SET_REFERRER', 'User', me.id, { referrerId: ref.id });
    return { name: ref.name, referralCode: ref.referralCode };
  }

  me(userId: string) {
    return this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: USER_PUBLIC_SELECT });
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    if (dto.phone) await this.linkPhone(userId, dto.phone);
    const { phone: _phone, ...rest } = dto;
    const data: Record<string, unknown> = { ...rest };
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
