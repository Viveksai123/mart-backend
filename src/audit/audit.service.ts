import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ci, pageArgs, paged } from '../common/paging';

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

  list(params: { entity?: string; q?: string; take?: number; skip?: number; page?: string; pageSize?: string }) {
    const where: Prisma.AuditLogWhereInput = {
      ...(params.entity ? { entity: { contains: params.entity.trim(), mode: 'insensitive' } } : {}),
      ...(params.q ? { OR: [{ action: ci(params.q) }, { entityId: ci(params.q) }, { user: { name: ci(params.q) } }, { user: { email: ci(params.q) } }] } : {}),
    };
    const args = pageArgs(params.page, params.pageSize);
    return paged(args, () => this.prisma.auditLog.count({ where }), (w) => this.prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      ...(args ? w : { take: Math.min(params.take ?? 100, 500), skip: params.skip ?? 0 }),
      include: { user: { select: { name: true, email: true, role: true } } },
    }));
  }
}
