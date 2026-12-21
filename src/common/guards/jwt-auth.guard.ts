import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private jwt: JwtService,
    private prisma: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [ctx.getHandler(), ctx.getClass()]);
    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;

    if (!token) {
      if (isPublic) return true;
      throw new UnauthorizedException('Please log in');
    }
    try {
      const payload = await this.jwt.verifyAsync<{ sub: string }>(token);
      // Always load the role from the DB so role changes / deactivation apply immediately
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { id: true, email: true, role: true, name: true, isActive: true },
      });
      if (!user || !user.isActive) throw new UnauthorizedException('Account disabled');
      req.user = { id: user.id, email: user.email, role: user.role, name: user.name };
      return true;
    } catch (e) {
      if (isPublic) return true;
      throw e instanceof UnauthorizedException ? e : new UnauthorizedException('Session expired, please log in again');
    }
  }
}
