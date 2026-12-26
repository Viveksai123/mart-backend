import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { AuthUser } from '../common/types';
import { randomCode } from '../common/utils';
import { PrismaService } from '../prisma/prisma.service';
import { CategoryDto, ProductDto, UpdateProductDto } from './catalog.dto';
import { ci, pageArgs, paged } from '../common/paging';

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

@Controller()
export class CatalogController {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  // ───── Categories ─────
  @Public()
  @Get('categories')
  categories() {
    return this.prisma.category.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { products: { where: { isActive: true } } } } },
    });
  }

  @Roles(Role.WAREHOUSE_MANAGER)
  @Post('categories')
  async createCategory(@Body() dto: CategoryDto, @CurrentUser() u: AuthUser) {
    const c = await this.prisma.category.create({ data: { ...dto, slug: slugify(dto.name) } });
    await this.audit.log(u.id, 'CREATE', 'Category', c.id, dto);
    return c;
  }

  @Roles(Role.WAREHOUSE_MANAGER)
  @Patch('categories/:id')
  async updateCategory(@Param('id') id: string, @Body() dto: CategoryDto, @CurrentUser() u: AuthUser) {
    const c = await this.prisma.category.update({ where: { id }, data: { ...dto, slug: slugify(dto.name) } });
    await this.audit.log(u.id, 'UPDATE', 'Category', id, dto);
    return c;
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete('categories/:id')
  async deleteCategory(@Param('id') id: string, @CurrentUser() u: AuthUser) {
    const count = await this.prisma.product.count({ where: { categoryId: id } });
    if (count) throw new BadRequestException('Move or delete the products in this category first');
    await this.prisma.category.delete({ where: { id } });
    await this.audit.log(u.id, 'DELETE', 'Category', id);
    return { ok: true };
  }

  // ───── Products ─────
  @Public()
  @Get('products')
  products(
    @Query('q') q?: string, @Query('category') category?: string, @Query('all') all?: string,
    @Query('categoryId') categoryId?: string, @Query('page') page?: string, @Query('pageSize') pageSize?: string,
  ) {
    const where: Prisma.ProductWhereInput = {};
    if (all !== '1') where.isActive = true;
    if (category) where.category = { slug: category };
    if (categoryId) where.categoryId = categoryId;
    if (q)
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { nameTe: { contains: q } },
        { sku: { equals: q.toUpperCase() } },
        { barcode: { equals: q } },
      ];
    return paged(pageArgs(page, pageSize), () => this.prisma.product.count({ where }), (w) => this.prisma.product.findMany({
      where,
      ...w,
      include: { category: { select: { id: true, name: true, nameTe: true, slug: true } } },
      orderBy: [{ category: { sortOrder: 'asc' } }, { name: 'asc' }],
    }));
  }

  @Public()
  @Get('products/barcode/:code')
  async byBarcode(@Param('code') code: string) {
    const p = await this.prisma.product.findFirst({ where: { OR: [{ barcode: code }, { sku: code.toUpperCase() }] } });
    if (!p) throw new NotFoundException('No product with this barcode');
    return p;
  }

  @Public()
  @Get('products/:id')
  async product(@Param('id') id: string) {
    const p = await this.prisma.product.findUnique({ where: { id }, include: { category: true } });
    if (!p) throw new NotFoundException('Product not found');
    return p;
  }

  @Roles(Role.WAREHOUSE_MANAGER)
  @Post('products')
  async createProduct(@Body() dto: ProductDto, @CurrentUser() u: AuthUser) {
    if (dto.price > dto.mrp) throw new BadRequestException('Selling price cannot be more than MRP');
    const p = await this.prisma.product.create({
      data: { ...dto, sku: (dto.sku || `FM-${randomCode(6)}`).toUpperCase(), barcode: dto.barcode || null },
    });
    await this.audit.log(u.id, 'CREATE', 'Product', p.id, dto);
    return p;
  }

  @Roles(Role.WAREHOUSE_MANAGER)
  @Patch('products/:id')
  async updateProduct(@Param('id') id: string, @Body() dto: UpdateProductDto, @CurrentUser() u: AuthUser) {
    const cur = await this.prisma.product.findUniqueOrThrow({ where: { id } });
    const mrp = dto.mrp ?? Number(cur.mrp);
    const price = dto.price ?? Number(cur.price);
    if (price > mrp) throw new BadRequestException('Selling price cannot be more than MRP');
    const data: Prisma.ProductUncheckedUpdateInput = { ...dto };
    if (dto.sku) data.sku = dto.sku.toUpperCase();
    if (dto.barcode === '') data.barcode = null;
    const p = await this.prisma.product.update({ where: { id }, data });
    await this.audit.log(u.id, 'UPDATE', 'Product', id, dto);
    return p;
  }

  @Roles(Role.SUPER_ADMIN)
  @Delete('products/:id')
  async deleteProduct(@Param('id') id: string, @CurrentUser() u: AuthUser) {
    // Soft delete: products referenced by orders must be kept for invoices
    await this.prisma.product.update({ where: { id }, data: { isActive: false } });
    await this.audit.log(u.id, 'DEACTIVATE', 'Product', id);
    return { ok: true };
  }
}
