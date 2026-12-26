import { PartialType } from '@nestjs/mapped-types';
import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { Prisma, PurchaseOrderStatus, Role, StockMovementType } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMinSize, IsArray, IsBoolean, IsDateString, IsEmail, IsEnum, IsInt, IsNumber, IsOptional, IsString, Length, Min, ValidateNested,
} from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { makeOrderNo, round2 } from '../common/utils';
import { PrismaService } from '../prisma/prisma.service';
import { ci, pageArgs, paged } from '../common/paging';

class SupplierDto {
  @IsString() @Length(2, 120) name!: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsString() gstin?: string;
}
class UpdateSupplierDto extends PartialType(SupplierDto) {
  @IsOptional() @IsBoolean() isActive?: boolean;
}
class POItemDto {
  @IsString() productId!: string;
  @IsInt() @Min(1) qty!: number;
  @Type(() => Number) @IsNumber() @Min(0) unitCost!: number;
  @IsOptional() @IsString() batchNo?: string;
  @IsOptional() @IsDateString() expiryDate?: string;
}
class PODto {
  @IsString() supplierId!: string;
  @IsOptional() @IsString() notes?: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => POItemDto) items!: POItemDto[];
}
class StockDto {
  @IsString() productId!: string;
  @IsEnum(StockMovementType) type!: StockMovementType;
  @IsInt() @Min(1) qty!: number;
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsString() batchNo?: string;
  @IsOptional() @IsDateString() expiryDate?: string;
  @IsOptional() @Type(() => Number) @IsNumber() purchasePrice?: number;
  @IsOptional() @IsString() supplierId?: string;
}

@Controller('inventory')
@Roles(Role.WAREHOUSE_MANAGER)
export class InventoryController {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  // ───── Suppliers ─────
  @Get('suppliers')
  suppliers() {
    return this.prisma.supplier.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { purchaseOrders: true } } } });
  }

  @Post('suppliers')
  async addSupplier(@Body() dto: SupplierDto, @CurrentUser() u: AuthUser) {
    const s = await this.prisma.supplier.create({ data: dto });
    await this.audit.log(u.id, 'CREATE', 'Supplier', s.id, dto);
    return s;
  }

  @Patch('suppliers/:id')
  async updateSupplier(@Param('id') id: string, @Body() dto: UpdateSupplierDto, @CurrentUser() u: AuthUser) {
    const s = await this.prisma.supplier.update({ where: { id }, data: dto });
    await this.audit.log(u.id, 'UPDATE', 'Supplier', id, dto);
    return s;
  }

  // ───── Purchase orders ─────
  @Get('purchase-orders')
  purchaseOrders(@Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const where: Prisma.PurchaseOrderWhereInput = q ? { OR: [{ poNumber: ci(q) }, { supplier: { name: ci(q) } }, { items: { some: { product: { name: ci(q) } } } }] } : {};
    return paged(pageArgs(page, pageSize), () => this.prisma.purchaseOrder.count({ where }), (w) => this.prisma.purchaseOrder.findMany({
      where,
      ...w,
      orderBy: { createdAt: 'desc' },
      include: { supplier: { select: { name: true } }, items: { include: { product: { select: { name: true, unit: true } } } } },
    }));
  }

  @Post('purchase-orders')
  async createPO(@Body() dto: PODto, @CurrentUser() u: AuthUser) {
    const total = round2(dto.items.reduce((s, i) => s + i.qty * i.unitCost, 0));
    const po = await this.prisma.purchaseOrder.create({
      data: {
        poNumber: makeOrderNo('PO'),
        supplierId: dto.supplierId,
        notes: dto.notes,
        total,
        items: {
          create: dto.items.map((i) => ({ ...i, expiryDate: i.expiryDate ? new Date(i.expiryDate) : null })),
        },
      },
    });
    await this.audit.log(u.id, 'CREATE', 'PurchaseOrder', po.id, { total });
    return po;
  }

  /** Receive goods → stock in, batch with expiry, purchase price updated */
  @Post('purchase-orders/:id/receive')
  async receivePO(@Param('id') id: string, @CurrentUser() u: AuthUser) {
    const po = await this.prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: true } });
    if (po.status !== PurchaseOrderStatus.ORDERED && po.status !== PurchaseOrderStatus.DRAFT)
      throw new BadRequestException('This purchase order is already closed');
    await this.prisma.$transaction(async (tx) => {
      for (const i of po.items) {
        await tx.product.update({ where: { id: i.productId }, data: { stock: { increment: i.qty }, purchasePrice: i.unitCost } });
        await tx.inventoryBatch.create({
          data: {
            productId: i.productId,
            supplierId: po.supplierId,
            batchNo: i.batchNo || po.poNumber,
            qtyReceived: i.qty,
            qtyRemaining: i.qty,
            purchasePrice: i.unitCost,
            expiryDate: i.expiryDate,
          },
        });
        await tx.stockMovement.create({ data: { productId: i.productId, type: StockMovementType.IN, qty: i.qty, reason: `PO ${po.poNumber}`, refId: po.id, userId: u.id } });
      }
      await tx.purchaseOrder.update({ where: { id }, data: { status: PurchaseOrderStatus.RECEIVED, receivedAt: new Date() } });
    });
    await this.audit.log(u.id, 'RECEIVE', 'PurchaseOrder', id);
    return { ok: true };
  }

  @Post('purchase-orders/:id/cancel')
  async cancelPO(@Param('id') id: string, @CurrentUser() u: AuthUser) {
    const po = await this.prisma.purchaseOrder.findUniqueOrThrow({ where: { id } });
    if (po.status === PurchaseOrderStatus.RECEIVED) throw new BadRequestException('Received orders cannot be cancelled');
    await this.prisma.purchaseOrder.update({ where: { id }, data: { status: PurchaseOrderStatus.CANCELLED } });
    await this.audit.log(u.id, 'CANCEL', 'PurchaseOrder', id);
    return { ok: true };
  }

  // ───── Stock ─────
  @Get('stock')
  stock() {
    return this.prisma.product.findMany({
      orderBy: { name: 'asc' },
      select: {
        id: true, name: true, nameTe: true, sku: true, barcode: true, unit: true, stock: true, lowStockThreshold: true,
        price: true, mrp: true, purchasePrice: true, isActive: true, category: { select: { name: true } },
      },
    });
  }

  @Get('alerts')
  async alerts() {
    const products = await this.prisma.product.findMany({ where: { isActive: true }, select: { id: true, name: true, unit: true, stock: true, lowStockThreshold: true } });
    const lowStock = products.filter((p) => p.stock <= p.lowStockThreshold);
    const in30 = new Date(Date.now() + 30 * 864e5);
    const expiring = await this.prisma.inventoryBatch.findMany({
      where: { qtyRemaining: { gt: 0 }, expiryDate: { lte: in30 } },
      include: { product: { select: { name: true, unit: true } } },
      orderBy: { expiryDate: 'asc' },
    });
    return { lowStock, expiring };
  }

  @Get('batches')
  batches(@Query('productId') productId?: string, @Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const where: Prisma.InventoryBatchWhereInput = {
      productId: productId || undefined,
      ...(q ? { OR: [{ product: { name: ci(q) } }, { batchNo: ci(q) }, { supplier: { name: ci(q) } }] } : {}),
    };
    return paged(pageArgs(page, pageSize), () => this.prisma.inventoryBatch.count({ where }), (w) => this.prisma.inventoryBatch.findMany({
      where,
      ...w,
      orderBy: { receivedAt: 'desc' },
      include: { product: { select: { name: true, unit: true } }, supplier: { select: { name: true } } },
    }), 300);
  }

  @Get('movements')
  movements(@Query('productId') productId?: string, @Query('q') q?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    const where: Prisma.StockMovementWhereInput = {
      productId: productId || undefined,
      ...(q ? { OR: [{ product: { name: ci(q) } }, { reason: ci(q) }, { refId: ci(q) }, { user: { name: ci(q) } }] } : {}),
    };
    return paged(pageArgs(page, pageSize), () => this.prisma.stockMovement.count({ where }), (w) => this.prisma.stockMovement.findMany({
      where,
      ...w,
      orderBy: { createdAt: 'desc' },
      include: { product: { select: { name: true, unit: true } }, user: { select: { name: true } } },
    }), 300);
  }

  /** Manual stock in / out / adjust (e.g. barcode scan at the counter, damaged goods) */
  @Post('stock')
  async moveStock(@Body() dto: StockDto, @CurrentUser() u: AuthUser) {
    const p = await this.prisma.product.findUniqueOrThrow({ where: { id: dto.productId } });
    const delta = dto.type === StockMovementType.OUT ? -dto.qty : dto.type === StockMovementType.ADJUST ? dto.qty - p.stock : dto.qty;
    if (p.stock + delta < 0) throw new BadRequestException(`Only ${p.stock} in stock`);
    await this.prisma.$transaction(async (tx) => {
      await tx.product.update({ where: { id: p.id }, data: { stock: { increment: delta }, ...(dto.purchasePrice ? { purchasePrice: dto.purchasePrice } : {}) } });
      await tx.stockMovement.create({ data: { productId: p.id, type: dto.type, qty: dto.type === StockMovementType.ADJUST ? delta : dto.qty, reason: dto.reason, userId: u.id } });
      if (dto.type === StockMovementType.IN)
        await tx.inventoryBatch.create({
          data: {
            productId: p.id,
            supplierId: dto.supplierId || null,
            batchNo: dto.batchNo || `MAN-${Date.now()}`,
            qtyReceived: dto.qty,
            qtyRemaining: dto.qty,
            purchasePrice: dto.purchasePrice,
            expiryDate: dto.expiryDate ? new Date(dto.expiryDate) : null,
          },
        });
    });
    await this.audit.log(u.id, `STOCK_${dto.type}`, 'Product', p.id, dto);
    return this.prisma.product.findUnique({ where: { id: p.id } });
  }
}
