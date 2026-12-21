import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AuditService {
  private logger = new Logger('Audit');
  constructor(private prisma: PrismaService) {}

  async log(userId: string | null | undefined, action: string, entity: string, entityId?: string, details?: unknown) {
    try {
      await this.prisma.auditLog.create({
        data: {
          userId: userId ?? null,
          action,
          entity,
          entityId,
          details: details === undefined ? undefined : (JSON.parse(JSON.stringify(details)) as Prisma.InputJsonValue),
        },
      });
    } catch (e) {
      this.logger.warn(`Failed to write audit log: ${(e as Error).message}`);
    }
  }

  list(params: { entity?: string; take?: number; skip?: number }) {
    return this.prisma.auditLog.findMany({
      where: params.entity ? { entity: params.entity } : undefined,
      orderBy: { createdAt: 'desc' },
      take: Math.min(params.take ?? 100, 500),
      skip: params.skip ?? 0,
      include: { user: { select: { name: true, email: true, role: true } } },
    });
  }
}
